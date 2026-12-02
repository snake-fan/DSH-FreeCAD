"""Self-contained native FreeCAD Assembly documents, links and solved joints.

The plugin supplies immutable task-local source files. Embedded prototypes retain
their FreeCAD feature graphs; native App::Link instances and Assembly joints are
saved in the resulting FCStd, rather than approximated by placement records.
"""

from contextlib import contextmanager
import hashlib
import importlib
import json
import math
import os
import re
import zipfile

from .document import CONSTRUCTION_TYPES, DocumentOperations, finite_vector, finite_number, validate_native_archive, vector_tuple
from .protocol import RpcError, job_path

IDENTIFIER = re.compile(r"^[A-Za-z_][A-Za-z0-9_]{0,63}$")
ELEMENT = re.compile(r"^(Face|Edge)([1-9][0-9]*)$")
JOINT_TYPES = {"fixed": "Fixed", "revolute": "Revolute"}
IDENTITY = {"position": [0.0, 0.0, 0.0], "rotation": [0.0, 0.0, 0.0, 1.0]}


def identifier(value, name):
    if not isinstance(value, str) or not IDENTIFIER.fullmatch(value):
        raise RpcError(-32602, name + " must be an ASCII identifier (1–64 letters, digits or underscores)")
    return value


def placement_value(value):
    value = IDENTITY if value is None else value
    if not isinstance(value, dict):
        raise RpcError(-32602, "Placement must have position and rotation fields")
    position = finite_vector(value.get("position"), "position")
    rotation = value.get("rotation")
    if not isinstance(rotation, (list, tuple)) or len(rotation) != 4:
        raise RpcError(-32602, "Placement rotation must be an x/y/z/w quaternion")
    rotation = [finite_number(number, "rotation") for number in rotation]
    norm = math.sqrt(sum(number * number for number in rotation))
    if abs(norm - 1.0) > 1e-5:
        raise RpcError(-32602, "Placement rotation must be a unit quaternion")
    return {"position": position, "rotation": [number / norm for number in rotation]}


@contextmanager
def native_without_viewproviders(App):
    """Official Assembly proxies support App.GuiUp=False for hidden documents.

    FreeCAD's GUI executable still sets GuiUp for hidden documents, whose
    ViewObjects are absent. Temporarily select the proxies' headless branch;
    no GUI application is created, shown, or manipulated here.
    """
    if os.environ.get("DSH_FREECAD_MODE") == "manual":
        yield
        return
    previous = App.GuiUp
    joint_class = importlib.import_module("JointObject").Joint
    redraw = joint_class.redrawJointPlacements
    undo = joint_class.undoPreSolve

    class WithoutView:
        ViewObject = None

        def __init__(self, joint):
            self.joint = joint

        def __getattr__(self, name):
            return getattr(self.joint, name)

    # 1.1.4's pure display callbacks do not honor GuiUp. Hidden GUI documents
    # can expose a default integer ViewObject.Proxy. Keep native connector and
    # solver logic intact, including undo's placement restoration, while hiding
    # only its final display callback. Nothing is attached to or saved in FCStd.
    joint_class.redrawJointPlacements = lambda _proxy, _joint: None
    joint_class.undoPreSolve = lambda proxy, joint: undo(proxy, WithoutView(joint))
    App.GuiUp = False
    try:
        yield
    finally:
        joint_class.redrawJointPlacements = redraw
        joint_class.undoPreSolve = undo
        App.GuiUp = previous


def open_document(App, path, hidden):
    # Only known native Assembly documents need the proxy restore guard. Other
    # imports keep the established document loading path.
    with zipfile.ZipFile(path) as archive:
        is_assembly = b'Assembly::AssemblyObject' in archive.read("Document.xml")
    if is_assembly and hidden:
        importlib.import_module("Assembly")
        importlib.import_module("JointObject")
        with native_without_viewproviders(App):
            return App.openDocument(str(path), hidden=True)
    return App.openDocument(str(path), hidden=hidden)


class AssemblyOperations:
    def _recompute_document(self):
        document = self._require()
        if self._assembly_root() is not None:
            with native_without_viewproviders(self.App):
                document.recompute()
        else:
            document.recompute()

    def _assembly_root(self):
        document = self._require()
        if document.Meta.get("DSHAssemblySchemaVersion") != "1":
            return None
        assembly = document.getObject("Assembly")
        if assembly is None or assembly.TypeId != "Assembly::AssemblyObject":
            raise RpcError(-32040, "The assembly root is missing or incompatible")
        return assembly

    def _native_assembly(self):
        importlib.import_module("Assembly")
        joint_module = importlib.import_module("JointObject")
        utilities = importlib.import_module("UtilsAssembly")
        preferences = self.App.ParamGet("User parameter:BaseApp/Preferences/Mod/Assembly")
        preferences.SetBool("SolveInJointCreation", False)
        preferences.SetBool("SolveOnRecompute", False)
        return joint_module, utilities

    def _placement(self, value):
        value = placement_value(value)
        return self.App.Placement(self.App.Vector(*value["position"]), self.App.Rotation(*value["rotation"]))

    def _placement_json(self, placement):
        return {"position": vector_tuple(placement.Base), "rotation": [float(number) for number in placement.Rotation.Q]}

    def _assembly_links(self):
        assembly = self._assembly_root()
        if assembly is None:
            raise RpcError(-32040, "This operation requires a plugin-created native Assembly")
        links = {}
        for obj in assembly.Group:
            if obj.TypeId == "App::Link" and hasattr(obj, "DSHInstanceId"):
                if obj.DSHInstanceId in links:
                    raise RpcError(-32040, "Duplicate assembly instance identity")
                links[obj.DSHInstanceId] = obj
        if not links:
            raise RpcError(-32040, "The assembly has no parts")
        return links

    def _validate_endpoint(self, value, links):
        if not isinstance(value, dict) or value.get("instanceId") not in links:
            raise RpcError(-32602, "Joint endpoint must identify an existing assembly instance")
        endpoint = {"instanceId": value["instanceId"]}
        if value.get("elementKey") is not None:
            element = value["elementKey"]
            match = ELEMENT.fullmatch(element) if isinstance(element, str) else None
            if not match:
                raise RpcError(-32602, "A joint element must be an exact FaceN or EdgeN")
            shape = links[endpoint["instanceId"]].Shape
            elements = shape.Faces if match[1] == "Face" else shape.Edges
            if int(match[2]) > len(elements):
                raise RpcError(-32602, "Joint geometry element does not exist in the source version")
            endpoint["elementKey"] = element
        return endpoint

    def _native_reference(self, endpoint, links):
        element = endpoint.get("elementKey", "")
        return (links[endpoint["instanceId"]], [element, element])

    def _endpoint_from_reference(self, reference, links):
        if not reference or len(reference) != 2 or reference[0] is None:
            raise RpcError(-32040, "Assembly joint has a missing reference")
        obj, subs = reference
        if obj not in links.values() or len(subs) != 2 or subs[0] != subs[1]:
            raise RpcError(-32040, "Assembly joint references an unsupported component")
        return self._validate_endpoint({"instanceId": obj.DSHInstanceId,
            **({"elementKey": subs[0]} if subs[0] else {})}, links)

    def _string_property(self, obj, name, value):
        if name not in obj.PropertiesList:
            obj.addProperty("App::PropertyString", name, "DSH provenance")
        setattr(obj, name, str(value))

    def _embedded_part(self, document, item, cache):
        path = job_path(self.root, item.get("path"), must_exist=True)
        actual_digest = hashlib.sha256(path.read_bytes()).hexdigest()
        if item.get("sourceSha256") != actual_digest:
            raise RpcError(-32040, "Archived assembly source does not match its SHA-256")
        key = (item["sourceVersionId"], item["objectId"], actual_digest)
        if key in cache:
            return cache[key]
        validate_native_archive(path)
        source = self.App.openDocument(str(path), hidden=True)
        try:
            if any(obj.TypeId.startswith("App::Link") or obj.TypeId == "Assembly::AssemblyObject" for obj in source.Objects):
                raise RpcError(-32602, "Nested or externally linked source assemblies are not supported in this version")
            selected = source.getObject(item.get("objectId", ""))
            if selected is None or not hasattr(selected, "Shape") or selected.Shape.isNull() or not selected.Shape.Solids:
                raise RpcError(-32602, "Assembly sources must select an existing solid object")
            if not selected.Shape.isValid():
                raise RpcError(-32602, "The selected source solid is invalid")
            source_volume = sum(abs(float(solid.Volume)) for solid in selected.Shape.Solids)
            root = selected
            parent = selected.getParentGeoFeatureGroup()
            if parent is not None and parent.TypeId == "PartDesign::Body":
                if parent.Tip != selected:
                    raise RpcError(-32602, "Select the final Body tip when assembling a parametric part")
                root = parent
            copied = document.copyObject(root, True)
            if isinstance(copied, (list, tuple)):
                copied = copied[0]
            copied.Visibility = False
            copied.Label = item.get("label") or root.Label
            self._string_property(copied, "DSHEmbeddedSourceVersion", item["sourceVersionId"])
            document.recompute()
            copied_volume = sum(abs(float(solid.Volume)) for solid in copied.Shape.Solids)
            if not math.isclose(copied_volume, source_volume, rel_tol=1e-7, abs_tol=1e-6):
                raise RpcError(-32040, "Embedding changed the source geometry or parameter dependencies")
            cache[key] = (copied, source_volume)
            return cache[key]
        finally:
            self.App.closeDocument(source.Name)
            self.App.setActiveDocument(document.Name)

    def create_assembly(self, params):
        if self.document is not None:
            raise RpcError(-32012, "A model is already open in this task")
        parts, joints = params.get("parts"), params.get("joints")
        if not isinstance(parts, list) or not 2 <= len(parts) <= 64:
            raise RpcError(-32602, "An assembly requires between 2 and 64 solid instances")
        if not isinstance(joints, list) or not 1 <= len(joints) <= 128:
            raise RpcError(-32602, "An assembly requires between 1 and 128 joints")
        ids = [identifier(item.get("instanceId"), "instanceId") for item in parts if isinstance(item, dict)]
        if len(ids) != len(parts) or len(set(ids)) != len(ids):
            raise RpcError(-32602, "Assembly instance IDs must be unique")
        ground_id = params.get("groundedInstanceId")
        if ground_id not in ids:
            raise RpcError(-32602, "groundedInstanceId must identify an instance")
        joint_ids = [identifier(item.get("jointId"), "jointId") for item in joints if isinstance(item, dict)]
        if len(joint_ids) != len(joints) or len(set(joint_ids)) != len(joint_ids):
            raise RpcError(-32602, "Assembly joint IDs must be unique")
        output = job_path(self.root, params.get("output", "model.FCStd"))
        joint_module, _ = self._native_assembly()
        document = self.App.newDocument("DSHAssembly", hidden=os.environ.get("DSH_FREECAD_MODE") != "manual")
        self.document = document
        try:
            document.Label = params.get("label") or "Assembly"
            document.Meta = {**document.Meta, "DSHAssemblySchemaVersion": "1", "DSHGenericDocument": "1"}
            assembly = document.addObject("Assembly::AssemblyObject", "Assembly")
            assembly.Type = "Assembly"
            group = assembly.newObject("Assembly::JointGroup", "Joints")
            cache, links = {}, {}
            for item in parts:
                for key in ("sourceVersionId", "sourceModelId", "sourceSha256", "objectId"):
                    if not isinstance(item.get(key), str) or not item[key]:
                        raise RpcError(-32602, key + " is required for an archived assembly part")
                prototype, source_volume = self._embedded_part(document, item, cache)
                link = assembly.newObject("App::Link", "Instance_" + item["instanceId"].replace("-", "_"))
                link.LinkedObject = prototype
                link.Label = item.get("label") or prototype.Label
                link.Placement = self._placement(item.get("placement"))
                link.Visibility = True
                for property_name, value in (("DSHInstanceId", item["instanceId"]), ("DSHSourceObjectId", item["objectId"]),
                    ("DSHSourceModelId", item["sourceModelId"]), ("DSHSourceVersionId", item["sourceVersionId"]),
                    ("DSHSourceSha256", item["sourceSha256"])):
                    self._string_property(link, property_name, value)
                link.addProperty("App::PropertyFloat", "DSHSourceVolume", "DSH provenance")
                link.DSHSourceVolume = source_volume
                links[item["instanceId"]] = link
            self._string_property(assembly, "DSHGroundedInstanceId", ground_id)
            self._string_property(assembly, "DSHGroundedPlacement", json.dumps(self._placement_json(links[ground_id].Placement)))
            ground = group.newObject("App::FeaturePython", "GroundedJoint")
            with native_without_viewproviders(self.App):
                joint_module.GroundedJoint(ground, links[ground_id])
            for spec in joints:
                if spec.get("type") not in JOINT_TYPES:
                    raise RpcError(-32602, "Only native fixed and revolute joints are currently supported")
                endpoint_a = self._validate_endpoint(spec.get("endpointA"), links)
                endpoint_b = self._validate_endpoint(spec.get("endpointB"), links)
                if endpoint_a["instanceId"] == endpoint_b["instanceId"]:
                    raise RpcError(-32602, "A joint must connect two different instances")
                joint = group.newObject("App::FeaturePython", "Joint_" + spec["jointId"].replace("-", "_"))
                with native_without_viewproviders(self.App):
                    joint_module.Joint(joint, joint_module.JointTypes.index(JOINT_TYPES[spec["type"]]))
                    joint.Offset1 = self._placement(spec.get("offsetA"))
                    joint.Offset2 = self._placement(spec.get("offsetB"))
                    joint.Proxy.setJointConnectors(joint, [self._native_reference(endpoint_a, links), self._native_reference(endpoint_b, links)])
                self._string_property(joint, "DSHJointId", spec["jointId"])
                joint.Visibility = False
            with native_without_viewproviders(self.App):
                document.recompute()
            self._solve_assembly()
            self._save(output)
            return self.inspect()
        except Exception:
            self.App.closeDocument(document.Name)
            self.document = None
            raise

    def _solve_assembly(self):
        assembly = self._assembly_root()
        self._native_assembly()
        self._validate_assembly_structure()
        with native_without_viewproviders(self.App):
            code = int(assembly.solve())
            assembly.Document.recompute()
        if code != 0:
            raise RpcError(-32041, "The native Assembly solver failed", {"solverCode": code})
        self._last_assembly_solver_code = code
        return code

    def _validate_assembly_structure(self):
        document = self._require()
        assembly = self._assembly_root()
        links = self._assembly_links()
        prototypes = {link.LinkedObject for link in links.values() if link.LinkedObject is not None}
        dependencies, pending = set(), list(prototypes)
        while pending:
            obj = pending.pop()
            if obj in dependencies:
                continue
            if obj.Document != document:
                raise RpcError(-32040, "Assembly dependencies must remain inside the FCStd")
            dependencies.add(obj)
            pending.extend(obj.OutList)
        for prototype in prototypes:
            if prototype.Visibility:
                raise RpcError(-32040, "Embedded prototype geometry must stay hidden; use its assembly instance")
        joints = [obj for obj in document.Objects if hasattr(obj, "DSHJointId")]
        if len({joint.DSHJointId for joint in joints}) != len(joints):
            raise RpcError(-32040, "Duplicate assembly joint identity")
        grounds = [obj for obj in document.Objects if obj not in dependencies and hasattr(obj, "ObjectToGround")]
        if len(grounds) != 1 or grounds[0].ObjectToGround != links.get(assembly.DSHGroundedInstanceId):
            raise RpcError(-32040, "The assembly must have exactly its declared native grounded joint")
        groups = [obj for obj in assembly.Group if obj.TypeId == "Assembly::JointGroup"]
        if len(groups) != 1:
            raise RpcError(-32040, "The assembly must have exactly one native joint group")
        if set(groups[0].Group) != set(joints) | set(grounds):
            raise RpcError(-32040, "The native joint group must contain exactly the declared joints and grounding")
        allowed = dependencies | set(links.values()) | set(joints) | set(grounds) | set(groups) | {assembly}
        for obj in document.Objects:
            if obj.TypeId == "App::Link" and obj not in links.values():
                raise RpcError(-32040, "An undeclared linked component is present in the assembly")
            if obj not in dependencies and hasattr(obj, "JointType") and obj not in joints:
                raise RpcError(-32040, "An undeclared native joint is present in the assembly")
            if obj not in allowed and obj.TypeId not in CONSTRUCTION_TYPES:
                if obj.TypeId.startswith("Assembly::") or (hasattr(obj, "Shape") and not obj.Shape.isNull() and obj.Shape.Faces) or hasattr(obj, "Mesh"):
                    raise RpcError(-32040, "An unsupported additional component is present in the assembly: " + obj.Name)
        for joint in joints:
            if getattr(joint, "Detach1", False) or getattr(joint, "Detach2", False):
                raise RpcError(-32040, "Detached joint connectors are not supported; offsets must drive the actual joint")
            self._endpoint_from_reference(joint.Reference1, links)
            self._endpoint_from_reference(joint.Reference2, links)

    def _assembly_geometry(self):
        document = self._require()
        links = self._assembly_links()
        result = []
        for instance_id, link in links.items():
            prototype = link.LinkedObject
            if prototype is None or prototype.Document != document:
                raise RpcError(-32040, "Assembly dependencies must be embedded in this FCStd")
            if not link.Visibility:
                raise RpcError(-32040, "An assembly instance is hidden; this version requires all declared instances to be visible")
            shape = self._world_geometry(link, link.Shape)
            if shape.isNull() or not shape.isValid() or not shape.Solids:
                raise RpcError(-32040, "Assembly instance has invalid solid geometry: " + instance_id)
            volume = sum(abs(float(solid.Volume)) for solid in shape.Solids)
            if not math.isclose(volume, float(link.DSHSourceVolume), rel_tol=1e-7, abs_tol=1e-6):
                raise RpcError(-32040, "Embedded part geometry differs from its archived source: " + instance_id)
            result.append((link, "shape", shape))
        return result

    def _document_geometry(self):
        if self._assembly_root() is not None:
            return self._assembly_geometry()
        return super()._document_geometry()

    def _geometry_identity(self, obj):
        if self._assembly_root() is not None and hasattr(obj, "DSHInstanceId"):
            return {"objectId": obj.DSHSourceObjectId, "instancePath": "Assembly/" + obj.DSHInstanceId}
        return super()._geometry_identity(obj)

    def inspect_assembly(self):
        assembly = self._assembly_root()
        _, utilities = self._native_assembly()
        links = self._assembly_links()
        document = self._require()
        # Solve on every independent reopen/inspection; never trust a persisted
        # "solved" label or stale placements as proof of assembly validity.
        code = self._solve_assembly()
        report = DocumentOperations.inspect_document(self)
        instances, joint_reports, checks = [], [], []
        for instance_id, link in links.items():
            connected = bool(assembly.isPartConnected(link))
            checks.append({"name": "assembly-connected:" + instance_id, "passed": connected})
            instances.append({"instanceId": instance_id, "instancePath": "Assembly/" + instance_id,
                "objectId": link.DSHSourceObjectId, "linkObjectId": link.Name,
                "sourceModelId": link.DSHSourceModelId, "sourceVersionId": link.DSHSourceVersionId,
                "sourceSha256": link.DSHSourceSha256, "placement": self._placement_json(link.Placement)})
        ground_id = assembly.DSHGroundedInstanceId
        if ground_id not in links:
            raise RpcError(-32040, "The grounded assembly instance is missing")
        grounded_placement = self._placement(json.loads(assembly.DSHGroundedPlacement))
        checks.append({"name": "assembly-grounded-position", "passed": bool(assembly.isPartGrounded(links[ground_id]))
                       and links[ground_id].Placement.isSame(grounded_placement, 1e-6)})
        for joint in document.Objects:
            if not hasattr(joint, "DSHJointId"):
                continue
            kind = next((key for key, native_name in JOINT_TYPES.items() if native_name == joint.JointType), None)
            if kind is None or getattr(joint, "Suppressed", False):
                raise RpcError(-32040, "An assembly joint is suppressed or has an unsupported type")
            endpoint_a = self._endpoint_from_reference(joint.Reference1, links)
            endpoint_b = self._endpoint_from_reference(joint.Reference2, links)
            placement_a = utilities.getJcsGlobalPlc(joint.Placement1, joint.Reference1)
            placement_b = utilities.getJcsGlobalPlc(joint.Placement2, joint.Reference2)
            position_error = float((placement_a.Base - placement_b.Base).Length)
            axis_a = placement_a.Rotation.multVec(self.App.Vector(0, 0, 1))
            axis_b = placement_b.Rotation.multVec(self.App.Vector(0, 0, 1))
            axis_error = float((axis_a - axis_b).Length)
            residual = {"position": position_error, "axis": axis_error}
            if kind == "fixed":
                angle = float((placement_a.Rotation.inverted() * placement_b.Rotation).Angle)
                residual["rotation"] = min(abs(angle), abs(2 * math.pi - angle))
            residual["passed"] = all(math.isfinite(value) and value <= 1e-5 for value in residual.values())
            checks.append({"name": "assembly-joint:" + joint.DSHJointId, "passed": residual["passed"], "actual": residual})
            joint_reports.append({"jointId": joint.DSHJointId, "type": kind, "endpointA": endpoint_a, "endpointB": endpoint_b,
                "offsetA": self._placement_json(joint.Offset1), "offsetB": self._placement_json(joint.Offset2), "residual": residual})
        if not joint_reports:
            raise RpcError(-32040, "The assembly has no native joints")
        self_contained = all(obj.LinkedObject is not None and obj.LinkedObject.Document == document
                             for obj in document.Objects if obj.TypeId == "App::Link")
        checks.append({"name": "assembly-self-contained", "passed": self_contained})
        report["kind"] = "assembly"
        report["checks"].extend(checks)
        report["geometry"]["valid"] = all(check["passed"] for check in report["checks"])
        report["capabilities"]["operations"] = ["edit-assembly"]
        report["assembly"] = {"objectId": assembly.Name, "selfContained": self_contained, "groundedInstanceId": ground_id,
            "solver": {"status": "solved" if all(check["passed"] for check in checks) else "invalid", "code": code,
                       "engine": "FreeCAD Assembly/Ondsel"}, "instances": instances, "joints": joint_reports}
        return report

    def edit_assembly(self, params):
        assembly = self._assembly_root()
        if assembly is None:
            raise RpcError(-32602, "This operation requires a native assembly version")
        joint_id = identifier(params.get("jointId"), "jointId")
        joint = next((obj for obj in self._require().Objects if getattr(obj, "DSHJointId", None) == joint_id), None)
        if joint is None:
            raise RpcError(-32602, "The requested assembly joint does not exist")
        offset = self._placement(params.get("offsetB"))
        links = self._assembly_links()
        selection = params.get("selection")
        if selection is not None:
            endpoints = [self._endpoint_from_reference(joint.Reference1, links), self._endpoint_from_reference(joint.Reference2, links)]
            if not isinstance(selection, dict) or not any(
                selection.get("instancePath") == "Assembly/" + endpoint["instanceId"]
                and selection.get("objectId") == links[endpoint["instanceId"]].DSHSourceObjectId
                for endpoint in endpoints):
                raise RpcError(-32602, "The selection does not identify either endpoint of this joint")
        document = self._require()
        document.openTransaction("Change native assembly joint offset")
        try:
            with native_without_viewproviders(self.App):
                joint.Offset2 = offset
                joint.Proxy.updateJCSPlacements(joint)
                document.recompute()
            self._solve_assembly()
            self._assert_valid()
            document.commitTransaction()
        except Exception:
            with native_without_viewproviders(self.App):
                document.abortTransaction()
                document.recompute()
            raise
        return self.inspect()

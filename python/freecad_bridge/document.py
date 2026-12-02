"""Version-independent document operations backed by FreeCAD's own importers.

Inputs are task-local snapshots. This module never writes the imported original.
Mesh facets deliberately have no CAD face/edge identifiers.
"""

import importlib
import math
import os
import re
import zipfile
from pathlib import Path
from xml.etree import ElementTree

from .protocol import RpcError, job_path, positive_number

FORMATS = {
    "fcstd": ("fcstd",), "step": ("step", "stp"), "iges": ("iges", "igs"),
    "brep": ("brep", "brp"), "stl": ("stl",), "obj": ("obj",), "3mf": ("3mf",),
}
MODULES = {"step": "Import", "iges": "Part", "brep": "Part", "stl": "Mesh", "obj": "Mesh", "3mf": "Mesh"}
REGISTERED_MODULES = {"step": {"Import", "ImportGui"}, "iges": {"Part", "Import", "ImportGui"}}
NUMERIC_PROPERTIES = {
    "App::PropertyLength", "App::PropertyDistance", "App::PropertyFloat", "App::PropertyInteger",
    "App::PropertyAngle", "App::PropertyFloatConstraint", "App::PropertyIntegerConstraint", "App::PropertyQuantityConstraint",
}
CONSTRUCTION_TYPES = {
    "App::Origin", "App::Plane", "App::Line", "App::Point", "PartDesign::Plane",
    "PartDesign::Line", "PartDesign::Point", "PartDesign::CoordinateSystem", "Sketcher::SketchObject",
}


def canonical_format(value):
    if not isinstance(value, str):
        raise RpcError(-32602, "A model format is required")
    value = value.lower().lstrip(".")
    for name, aliases in FORMATS.items():
        if value in aliases:
            return name
    raise RpcError(-32602, "Unsupported model format: " + value)


def finite_number(value, name, maximum=1000000):
    if isinstance(value, bool) or not isinstance(value, (int, float)) or not math.isfinite(value) or abs(value) > maximum:
        raise RpcError(-32602, name + " must be a finite number within +/- " + str(maximum))
    return float(value)


def finite_vector(value, name):
    if not isinstance(value, (list, tuple)) or len(value) != 3:
        raise RpcError(-32602, name + " must contain three numbers")
    return [finite_number(item, name) for item in value]


def vector_tuple(vector):
    return [float(vector.x), float(vector.y), float(vector.z)]


def geometry_bounds(geometry):
    box = geometry.BoundBox
    return {"min": [float(box.XMin), float(box.YMin), float(box.ZMin)],
            "max": [float(box.XMax), float(box.YMax), float(box.ZMax)]}


def merged_bounds(values):
    return {"min": [min(value["min"][i] for value in values) for i in range(3)],
            "max": [max(value["max"][i] for value in values) for i in range(3)]}


def property_is_read_only(obj, name):
    mode = obj.getEditorMode(name)
    if isinstance(mode, int):
        return bool(mode & 1)
    # FreeCAD 1.1 returns named status flags; earlier builds return a bit mask.
    return "ReadOnly" in mode


def validate_native_archive(path):
    """Reject external document links before FreeCAD can resolve outside the snapshot.

    External dependency packaging belongs to the assembly phase. The source is
    retained by the host and a missing dependency must never silently disappear.
    """
    try:
        with zipfile.ZipFile(path) as archive:
            entry = archive.getinfo("Document.xml")
            if entry.file_size > 32 * 1024 * 1024:
                raise RpcError(-32602, "FCStd document metadata exceeds 32 MiB")
            document = ElementTree.fromstring(archive.read(entry))
    except (OSError, zipfile.BadZipFile, KeyError, ElementTree.ParseError) as error:
        raise RpcError(-32602, "Invalid FCStd document: " + str(error))
    for element in document.iter():
        tag = element.tag.rsplit("}", 1)[-1].lower()
        if tag.startswith("xlink") and any(element.attrib.get(key) for key in ("file", "path", "document")):
            raise RpcError(-32030, "This FCStd references an external document; import a self-contained model. External assembly dependencies are not yet supported")


class DocumentOperations:
    def _is_generic(self):
        document = self._require()
        if document.Meta.get("DSHGenericDocument") == "1":
            return True
        parameters = document.getObject("Parameters")
        original_objects = {"Parameters", "Bracket", "BaseSketch", "BasePad", "WallSketch", "WallPad", "HoleSketch", "MountingHole"}
        if {obj.Name for obj in document.Objects if obj.TypeId not in CONSTRUCTION_TYPES or obj.TypeId == "Sketcher::SketchObject"} != original_objects:
            return True
        body, result = document.getObject("Bracket"), document.getObject("MountingHole")
        return not (parameters and all(name in parameters.PropertiesList for name in ("Width", "Depth", "Height", "Thickness", "HoleDiameter"))
                    and body and result and body.TypeId == "PartDesign::Body" and body.Tip == result
                    and self._visible(result) and body.Placement == self.App.Placement())

    def _mark_generic(self):
        document = self._require()
        metadata = dict(document.Meta)
        metadata["DSHGenericDocument"] = "1"
        document.Meta = metadata

    def _registered_formats(self, direction):
        getter = self.App.getImportType if direction == "import" else self.App.getExportType
        registry = getter()
        result = ["fcstd"]
        for name, aliases in FORMATS.items():
            if name == "fcstd":
                continue
            module_name = MODULES[name]
            registered = False
            for key, modules in registry.items():
                names = [modules] if isinstance(modules, str) else list(modules)
                extensions = re.findall(r"[a-z0-9]+", key.lower())
                accepted_modules = REGISTERED_MODULES.get(name, {module_name})
                if accepted_modules.intersection(names) and any(alias in extensions for alias in aliases):
                    registered = True
                    break
            if not registered:
                continue
            try:
                module = importlib.import_module(module_name)
                if callable(getattr(module, "insert" if direction == "import" else "export", None)):
                    result.append(name)
            except ImportError:
                continue
        return result

    def capabilities(self, params=None):
        imports = self._registered_formats("import")
        exports = self._registered_formats("export")
        operations = ["set-property", "translate", "cut-cylinder", "scale-mesh", "fillet", "chamfer", "add-feature"]
        if self.document is not None:
            objects = self._document_geometry()
            kinds = {kind for _, kind, _ in objects}
            operations = []
            if any(obj.getParentGeoFeatureGroup() is None for obj, _, _ in objects):
                operations.append("translate")
            if self._editable_properties():
                operations.append("set-property")
            if any(kind == "shape" and geometry.Solids and (obj.getParentGeoFeatureGroup() is None
                    or (obj.getParentGeoFeatureGroup().TypeId == "PartDesign::Body"
                        and obj.getParentGeoFeatureGroup().getParentGeoFeatureGroup() is None))
                   for obj, kind, geometry in objects):
                operations.append("cut-cylinder")
            if "mesh" in kinds:
                operations.append("scale-mesh")
            if any(kind == "shape" and obj.getParentGeoFeatureGroup() is not None
                   and obj.getParentGeoFeatureGroup().TypeId == "PartDesign::Body"
                   and obj.getParentGeoFeatureGroup().Tip == obj and len(geometry.Solids) == 1
                   for obj, kind, geometry in objects):
                operations.extend(("fillet", "chamfer"))
                if self._require().Meta.get("DSHPartDesign"):
                    operations.append("add-feature")
            if kinds != {"shape"}:
                exports = [item for item in exports if item not in ("step", "iges", "brep")]
        return {"importFormats": imports, "exportFormats": exports, "operations": operations}

    def import_model(self, params):
        path = job_path(self.root, params.get("path"), must_exist=True,
                        extensions=[extension for aliases in FORMATS.values() for extension in aliases])
        format_name = canonical_format(params.get("format", path.suffix))
        if canonical_format(path.suffix) != format_name:
            raise RpcError(-32602, "Model extension does not match the requested format")
        output = job_path(self.root, params.get("output", "model.FCStd"))
        if output == path:
            raise RpcError(-32602, "The imported original must not be overwritten")
        if self.document is not None:
            raise RpcError(-32012, "A model is already open in this task")
        if format_name not in self._registered_formats("import"):
            raise RpcError(-32031, "This FreeCAD installation has no importer for " + format_name)
        document = None
        try:
            if format_name == "fcstd":
                validate_native_archive(path)
                from .assembly import open_document
                document = open_document(self.App, path, hidden=os.environ.get("DSH_FREECAD_MODE") != "manual")
                self.document = document
            else:
                document = self.App.newDocument("DSHImportedModel", hidden=os.environ.get("DSH_FREECAD_MODE") != "manual")
                self.document = document
                importlib.import_module(MODULES[format_name]).insert(str(path), document.Name)
            if params.get("label"):
                document.Label = str(params["label"])
            self._mark_generic()
            self._recompute_document()
            self._assert_valid()
            self._save(output)
            self._show()
            return self.inspect()
        except Exception:
            if document is not None:
                self.App.closeDocument(document.Name)
            self.document = None
            raise

    def _visible(self, obj):
        if not getattr(obj, "Visibility", getattr(getattr(obj, "ViewObject", None), "Visibility", True)):
            return False
        parent = obj.getParentGeoFeatureGroup() if hasattr(obj, "getParentGeoFeatureGroup") else None
        seen = set()
        while parent is not None and parent.Name not in seen:
            seen.add(parent.Name)
            if not getattr(parent, "Visibility", getattr(getattr(parent, "ViewObject", None), "Visibility", True)):
                return False
            parent = parent.getParentGeoFeatureGroup() if hasattr(parent, "getParentGeoFeatureGroup") else None
        return True

    def _world_geometry(self, obj, geometry):
        result = geometry.copy()
        if hasattr(obj, "getGlobalPlacement") and hasattr(obj, "Placement"):
            # Shape/Mesh already includes the feature's own placement. Only add
            # the parent container transform; avoid applying placement twice.
            delta = obj.getGlobalPlacement().multiply(obj.Placement.inverse())
            result.Placement = delta.multiply(result.Placement)
        return result

    def _geometry_identity(self, obj):
        return {"objectId": obj.Name}

    def _document_geometry(self):
        document = self._require()
        result = []
        for obj in document.Objects:
            if obj.TypeId.startswith("App::Link"):
                raise RpcError(-32030, "Linked instances require assembly support; import a self-contained single-part document")
            # App::Part exposes a computed aggregate Shape in current FreeCAD.
            # Its children are traversed separately and already receive their
            # parent's world transform; counting both doubles STEP assemblies.
            if obj.TypeId in CONSTRUCTION_TYPES or not self._visible(obj) or obj.TypeId in ("PartDesign::Body", "App::Part"):
                continue
            if hasattr(obj, "Mesh"):
                mesh = obj.Mesh
                if mesh.CountFacets:
                    result.append((obj, "mesh", self._world_geometry(obj, mesh)))
            elif hasattr(obj, "Shape") and not obj.Shape.isNull():
                # Sketches are construction geometry, not a second copy of the
                # final feature. A surface/solid must have actual faces.
                if obj.Shape.Faces:
                    result.append((obj, "shape", self._world_geometry(obj, obj.Shape)))
        if not result:
            raise RpcError(-32014, "The document has no visible surface, solid, or triangle mesh")
        return result

    def _editable_properties(self):
        result = []
        for obj in self._require().Objects:
            expressions = dict(getattr(obj, "ExpressionEngine", []))
            for name in obj.PropertiesList:
                if obj.getTypeIdOfProperty(name) not in NUMERIC_PROPERTIES:
                    continue
                if property_is_read_only(obj, name):
                    continue
                if any(key == name or key.startswith(name + ".") for key in expressions):
                    continue
                value = getattr(obj, name)
                numeric = value.Value if hasattr(value, "Value") else value
                if isinstance(numeric, bool) or not isinstance(numeric, (int, float)) or not math.isfinite(numeric):
                    continue
                entry = {"objectId": obj.Name, "name": name, "value": float(numeric)}
                if hasattr(value, "Unit"):
                    entry["unit"] = str(value.Unit)
                result.append(entry)
        return result

    def inspect_document(self):
        document = self._require()
        objects = self._document_geometry()
        object_reports = []
        cylinders = []
        checks = []
        total_volume = 0.0
        solid_count = 0
        for obj, kind, geometry in objects:
            identity = self._geometry_identity(obj)
            box = geometry_bounds(geometry)
            valid_bounds = all(math.isfinite(number) for key in ("min", "max") for number in box[key])
            if kind == "shape":
                valid = bool(geometry.isValid())
                solid_count += len(geometry.Solids)
                total_volume += sum(abs(float(solid.Volume)) for solid in geometry.Solids)
                for index, face in enumerate(geometry.Faces):
                    surface = face.Surface
                    if isinstance(surface, self.Part.Cylinder):
                        cylinders.append({**identity, "elementKey": "Face%d" % (index + 1),
                                          "radius": float(surface.Radius), "center": vector_tuple(surface.Center),
                                          "axis": vector_tuple(surface.Axis)})
            else:
                vertices, facets = geometry.Topology
                valid = bool(facets) and all(math.isfinite(number) for vertex in vertices for number in vector_tuple(vertex))
                valid = valid and all(len(set(facet)) == 3 for facet in facets)
            checks.append({"name": "valid-" + kind + ":" + obj.Name, "passed": valid and valid_bounds})
            object_reports.append({**identity, "label": obj.Label, "kind": kind, "bounds": box,
                                   "dependencies": sorted({item.Name for item in obj.OutListRecursive}),
                                   "volume": sum(abs(float(solid.Volume)) for solid in geometry.Solids) if kind == "shape" else 0.0,
                                   "solidCount": len(geometry.Solids) if kind == "shape" else 0,
                                   "facetCount": int(geometry.CountFacets) if kind == "mesh" else None})
        invalid_objects = [obj.Name for obj in document.Objects
                           if any("invalid" in str(state).lower() or "error" in str(state).lower() for state in obj.State)]
        checks.append({"name": "document-recompute", "passed": not invalid_objects, "actual": invalid_objects})
        return {"kind": "document", "documentName": document.Name, "label": document.Label,
                "objectId": self._geometry_identity(objects[0][0])["objectId"], "parameters": None, "objects": object_reports,
                "editableProperties": self._editable_properties(), "capabilities": self.capabilities(),
                "geometry": {"valid": all(check["passed"] for check in checks), "solidCount": solid_count,
                             "volume": total_volume, "bounds": merged_bounds([item["bounds"] for item in object_reports]),
                             "holeDiameter": None, "cylinderFaces": cylinders}, "checks": checks}

    def edit_model(self, params):
        operation = params.get("operation")
        if not isinstance(operation, dict):
            raise RpcError(-32602, "A structured edit operation is required")
        document = self._require()
        object_id = operation.get("objectId")
        if not isinstance(object_id, str) or not object_id:
            raise RpcError(-32602, "An exact objectId is required")
        obj = document.getObject(object_id)
        if obj is None:
            raise RpcError(-32602, "Object does not exist in the selected version: " + object_id)
        kind = operation.get("kind")
        if kind not in ("set-property", "translate", "cut-cylinder", "scale-mesh", "fillet", "chamfer", "add-feature"):
            raise RpcError(-32602, "Unsupported edit operation")
        before_metadata = dict(document.Meta)
        checks = []
        document.openTransaction("DSH " + kind)
        try:
            if kind == "set-property":
                name = operation.get("property")
                if not isinstance(name, str) or not name:
                    raise RpcError(-32602, "An exact property name is required")
                writable = {(entry["objectId"], entry["name"]) for entry in self._editable_properties()}
                if (object_id, name) not in writable:
                    raise RpcError(-32602, "Property is not a writable numeric parameter; edit its source parameter if it has an expression")
                value = finite_number(operation.get("value"), "value")
                property_type = obj.getTypeIdOfProperty(name)
                if "Integer" in property_type and not value.is_integer():
                    raise RpcError(-32602, "An integer property requires an integer value")
                setattr(obj, name, int(value) if "Integer" in property_type else value)
                document.recompute()
                actual = getattr(obj, name)
                actual = float(actual.Value if hasattr(actual, "Value") else actual)
                checks.append({"name": "requested-property", "passed": math.isclose(actual, value, abs_tol=1e-8),
                               "actual": actual, "expected": value})
            elif kind == "translate":
                vector = finite_vector(operation.get("vector"), "vector")
                renderable = {item.Name for item, _, _ in self._document_geometry()}
                if object_id not in renderable or not hasattr(obj, "Placement"):
                    raise RpcError(-32602, "Translate requires a visible geometric object")
                if obj.getParentGeoFeatureGroup() is not None:
                    raise RpcError(-32602, "Translate nested features through their parent document in FreeCAD; this operation accepts top-level geometry")
                before = vector_tuple(obj.Placement.Base)
                placement = obj.Placement
                placement.Base = placement.Base + self.App.Vector(*vector)
                obj.Placement = placement
                document.recompute()
                actual = vector_tuple(obj.Placement.Base)
                expected = [value + offset for value, offset in zip(before, vector)]
                checks.append({"name": "requested-translation", "passed": all(math.isclose(a, b, abs_tol=1e-8) for a, b in zip(actual, expected)),
                               "actual": actual, "expected": expected})
            elif kind == "cut-cylinder":
                diameter = positive_number(operation.get("diameter"), "diameter")
                depth = positive_number(operation.get("depth"), "depth")
                position = finite_vector(operation.get("position"), "position")
                direction = self.App.Vector(*finite_vector(operation.get("direction"), "direction"))
                if direction.Length < 1e-12:
                    raise RpcError(-32602, "Cylinder direction cannot be zero")
                direction.normalize()
                geometry = next((shape for item, item_kind, shape in self._document_geometry() if item.Name == object_id and item_kind == "shape"), None)
                if geometry is None or not geometry.Solids:
                    raise RpcError(-32602, "Cylinder cutting requires a visible solid object")
                tool = self.Part.makeCylinder(diameter / 2, depth, self.App.Vector(*position), direction)
                difference = geometry.cut(tool)
                if difference.isNull() or not difference.isValid() or not difference.Solids:
                    raise RpcError(-32015, "Cut would remove the entire object or create invalid geometry")
                removed = float(geometry.Volume - difference.Volume)
                if removed <= 1e-8:
                    raise RpcError(-32015, "Cut cylinder does not remove material from the selected solid")
                cutter = document.addObject("Part::Cylinder", "DSHCutTool")
                cutter.Radius = diameter / 2
                cutter.Height = depth
                cutter.Placement = self.App.Placement(self.App.Vector(*position), self.App.Rotation(self.App.Vector(0, 0, 1), direction))
                # Keep the native source as a live dependency so parameters
                # continue to drive the result after adding the cut feature.
                parent = obj.getParentGeoFeatureGroup()
                if parent is not None and (parent.TypeId != "PartDesign::Body" or parent.getParentGeoFeatureGroup() is not None):
                    raise RpcError(-32602, "Cut nested container geometry in FreeCAD; this tool accepts top-level shapes and Body tips")
                base = parent if parent is not None else obj
                cut = document.addObject("Part::Cut", "DSHCut")
                cut.Base = base
                cut.Tool = cutter
                document.recompute()
                obj.Visibility = False
                if base != obj:
                    base.Visibility = False
                    if parent is not None:
                        parent.Visibility = False
                cutter.Visibility = False
                cut.Visibility = True
                checks.append({"name": "material-removed", "passed": float(cut.Shape.Volume) < float(geometry.Volume) - 1e-8,
                               "actual": float(geometry.Volume - cut.Shape.Volume)})
            elif kind in ("fillet", "chamfer"):
                checks.append(self._finish_edges(obj, operation))
            elif kind == "add-feature":
                self._add_part_feature(obj, operation)
            else:
                factor = positive_number(operation.get("factor"), "factor", maximum=1000)
                if not hasattr(obj, "Mesh") or not obj.Mesh.CountFacets:
                    raise RpcError(-32602, "Mesh scaling requires a triangle-mesh object")
                mesh = obj.Mesh.copy()
                original_count = mesh.CountFacets
                before = geometry_bounds(mesh)
                matrix = self.App.Matrix()
                matrix.scale(factor, factor, factor)
                mesh.transform(matrix)
                obj.Mesh = mesh
                document.recompute()
                after = geometry_bounds(obj.Mesh)
                expected = {key: [coordinate * factor for coordinate in before[key]] for key in ("min", "max")}
                checks.append({"name": "mesh-scale", "passed": obj.Mesh.CountFacets == original_count and all(
                    math.isclose(after[key][i], expected[key][i], abs_tol=1e-5, rel_tol=1e-6) for key in ("min", "max") for i in range(3)),
                    "actual": after, "expected": expected})
            self._mark_generic()
            document.recompute()
            self._assert_valid()
            if not all(check["passed"] for check in checks):
                raise RpcError(-32015, "The requested edit did not pass its result checks", {"checks": checks})
            document.commitTransaction()
        except Exception:
            document.abortTransaction()
            document.Meta = before_metadata
            document.recompute()
            raise
        report = self.inspect()
        report["checks"].extend(checks)
        return report

    def preview_document(self, params):
        for key in ("modelId", "versionId"):
            if not isinstance(params.get(key), str) or not params[key]:
                raise RpcError(-32602, key + " is required for version-bound previews")
        tolerance = positive_number(params.get("tolerance", 0.15), "tolerance", maximum=10)
        meshes = []
        objects = self._document_geometry()
        for obj, kind, geometry in objects:
            positions, indices, faces, edges = [], [], [], []
            if kind == "mesh":
                vertices, triangles = geometry.Topology
                for point in vertices:
                    positions.extend(vector_tuple(point))
                for triangle in triangles:
                    indices.extend(triangle)
            else:
                # IGES surfaces may arrive without a triangulation attached to
                # their parent shape. Mesh the complete shape before extracting
                # face-local ranges so each CAD FaceN retains its identity.
                try:
                    geometry.tessellate(tolerance)
                except (RuntimeError, SystemError):
                    pass  # Some IGES faces need the MeshPart mesher below.
                for index, face in enumerate(geometry.Faces):
                    try:
                        vertices, triangles = face.tessellate(tolerance)
                    except (RuntimeError, SystemError):
                        mesh_part = importlib.import_module("MeshPart")
                        face_mesh = mesh_part.meshFromShape(Shape=face, LinearDeflection=tolerance,
                                                           AngularDeflection=0.5, Relative=False)
                        vertices, triangles = face_mesh.Topology
                    offset, start = len(positions) // 3, len(indices) // 3
                    for point in vertices:
                        positions.extend(vector_tuple(point))
                    for triangle in triangles:
                        indices.extend(vertex + offset for vertex in triangle)
                    faces.append({"elementKey": "Face%d" % (index + 1), "start": start, "count": len(triangles)})
                for index, edge in enumerate(geometry.Edges):
                    points = edge.discretize(Deflection=tolerance)
                    edges.append({"elementKey": "Edge%d" % (index + 1), "points": [vector_tuple(point) for point in points]})
            meshes.append({**self._geometry_identity(obj), "label": obj.Label, "geometryKind": kind, "positions": positions,
                           "indices": indices, "faces": faces, "edges": edges, "color": "#75a6db"})
        return {"schemaVersion": 1, "modelId": params["modelId"], "versionId": params["versionId"], "units": "mm",
                "bounds": merged_bounds([geometry_bounds(geometry) for _, _, geometry in objects]), "meshes": meshes}

    def export_model(self, params):
        format_name = canonical_format(params.get("format"))
        path = job_path(self.root, params.get("path"), extensions=FORMATS[format_name])
        if format_name not in self.capabilities()["exportFormats"]:
            raise RpcError(-32031, "This document/FreeCAD installation cannot export " + format_name)
        self._assert_valid()
        if path.exists():
            raise RpcError(-32602, "Export must use a new output file")
        path.parent.mkdir(parents=True, exist_ok=True)
        objects = self._document_geometry()
        if format_name == "fcstd":
            self._require().saveCopy(str(path))
        else:
            module = importlib.import_module(MODULES[format_name])
            # Export temporary world-space geometry to preserve container placements
            # and exclude hidden history. The original document is untouched.
            export_document = self.App.newDocument("DSHExport", hidden=True)
            try:
                targets = []
                for source, kind, geometry in objects:
                    target = export_document.addObject("Mesh::Feature" if kind == "mesh" else "Part::Feature", source.Name)
                    target.Label = source.Label
                    if kind == "mesh":
                        target.Mesh = geometry
                    else:
                        target.Shape = geometry
                    targets.append(target)
                export_document.recompute()
                module.export(targets, str(path))
            finally:
                self.App.closeDocument(export_document.Name)
                self.App.setActiveDocument(self._require().Name)
        if not path.is_file() or path.stat().st_size == 0:
            raise RpcError(-32013, "FreeCAD did not produce the requested export")
        return {"format": format_name, "path": str(path), "objectCount": len(objects)}

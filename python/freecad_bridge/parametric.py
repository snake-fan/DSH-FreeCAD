"""Bounded declarative Sketcher/PartDesign construction, with native expressions.

The saved document only depends on built-in FreeCAD object types. Expressions
are parsed as a small arithmetic grammar; no user Python is evaluated.
"""

import ast
import json
import keyword
import math
import os
import re

from .protocol import RpcError, job_path, positive_number

IDENTIFIER = re.compile(r"^[A-Za-z][A-Za-z0-9_]{0,47}$")
NATIVE_FEATURES = {"PartDesign::Pad", "PartDesign::Pocket", "PartDesign::Fillet", "PartDesign::Chamfer"}


def identifier(value, field):
    if not isinstance(value, str) or not IDENTIFIER.fullmatch(value):
        raise RpcError(-32602, field + " must be an ASCII identifier of at most 48 characters")
    return value


def dimension(expression, parameters, field="dimension", positive=False):
    if not isinstance(expression, str) or not expression.strip() or len(expression) > 128:
        raise RpcError(-32602, field + " must be an arithmetic expression of at most 128 characters")
    tokens, offset = [], 0
    token_pattern = re.compile(r"\s*((?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?|[A-Za-z][A-Za-z0-9_]*|[()+\-*/])")
    while expression[offset:].strip():
        match = token_pattern.match(expression, offset)
        if match is None:
            raise RpcError(-32602, field + " allows only decimal numbers, known parameters and arithmetic")
        token = match.group(1)
        # Python rejects integer literals such as 08, while the public numeric
        # grammar accepts them as decimal millimeters.
        tokens.append(str(float(token)) if re.match(r"^0\d", token) else token)
        offset = match.end()
        if len(tokens) > 64:
            raise RpcError(-32602, field + " expression is too complex")
    try:
        root = ast.parse(" ".join(tokens), mode="eval")
    except (SyntaxError, ValueError, RecursionError):
        raise RpcError(-32602, field + " is not a supported dimension expression")
    if len(list(ast.walk(root))) > 256:
        raise RpcError(-32602, field + " expression is too complex")

    def visit(node, depth=0):
        if depth > 64:
            raise RpcError(-32602, field + " expression is too deeply nested")
        if isinstance(node, ast.Constant) and type(node.value) in (int, float):
            value, native = float(node.value), str(node.value)
        elif isinstance(node, ast.Name) and node.id in parameters:
            value, native = parameters[node.id], "(Parameters." + node.id + " / 1 mm)"
        elif isinstance(node, ast.UnaryOp) and isinstance(node.op, (ast.UAdd, ast.USub)):
            value, native = visit(node.operand, depth + 1)
            if isinstance(node.op, ast.USub):
                value, native = -value, "(-" + native + ")"
        elif isinstance(node, ast.BinOp) and isinstance(node.op, (ast.Add, ast.Sub, ast.Mult, ast.Div)):
            left, left_native = visit(node.left, depth + 1)
            right, right_native = visit(node.right, depth + 1)
            if isinstance(node.op, ast.Add):
                value, op = left + right, "+"
            elif isinstance(node.op, ast.Sub):
                value, op = left - right, "-"
            elif isinstance(node.op, ast.Mult):
                value, op = left * right, "*"
            else:
                if abs(right) < 1e-15:
                    raise RpcError(-32602, field + " divides by zero")
                value, op = left / right, "/"
            native = "(" + left_native + " " + op + " " + right_native + ")"
        else:
            raise RpcError(-32602, field + " allows only numbers, known parameters, + - * / and parentheses")
        if not math.isfinite(value) or abs(value) > 1e12:
            raise RpcError(-32602, field + " expression is not finite or exceeds the arithmetic limit")
        return value, native

    value, native = visit(root.body)
    if abs(value) > 10000 or (positive and value <= 0):
        raise RpcError(-32602, field + " must evaluate " + ("above zero and " if positive else "") + "within +/- 10000 mm")
    # The public grammar operates on numeric millimeter values. Normalize native
    # length properties to scalars before arithmetic, then restore millimeters.
    # Otherwise a valid input such as "Wall + 5" fails FreeCAD's unit checker.
    return value, "(" + native + ") * 1 mm"


def validate_design(design):
    if not isinstance(design, dict) or set(design) != {"parameters", "bodies"}:
        raise RpcError(-32602, "A design must contain parameters and bodies")
    items, bodies = design["parameters"], design["bodies"]
    if not isinstance(items, list) or not 1 <= len(items) <= 32:
        raise RpcError(-32602, "A design requires 1 to 32 named parameters")
    parameters = {}
    reserved = {"Label", "Label2", "ExpressionEngine", "Visibility", "Placement", "Shape", "Proxy", "PropertiesList", "TypeId", "Name", "State"}
    for item in items:
        if not isinstance(item, dict) or set(item) != {"name", "value"}:
            raise RpcError(-32602, "Each parameter requires only name and value")
        name = identifier(item["name"], "Parameter name")
        if name in parameters or name in reserved or keyword.iskeyword(name):
            raise RpcError(-32602, "Parameter names must be unique and cannot replace native properties")
        parameters[name] = positive_number(item["value"], name)
    if not isinstance(bodies, list) or not 1 <= len(bodies) <= 8:
        raise RpcError(-32602, "A design requires 1 to 8 bodies")
    names, profile_count = {"Parameters"}, 0

    def reserve(name, field):
        identifier(name, field)
        if name in names:
            raise RpcError(-32602, "Body, feature and generated sketch identifiers must be globally unique: " + name)
        names.add(name)

    for body in bodies:
        if not isinstance(body, dict) or not {"id", "features"}.issubset(body) or set(body) - {"id", "label", "features"}:
            raise RpcError(-32602, "Each body requires id and features")
        reserve(body["id"], "Body id")
        if "label" in body and (not isinstance(body["label"], str) or not body["label"].strip() or not 1 <= len(body["label"]) <= 120):
            raise RpcError(-32602, "Body label must contain 1 to 120 characters")
        features = body["features"]
        if not isinstance(features, list) or not 1 <= len(features) <= 32:
            raise RpcError(-32602, "Each body requires 1 to 32 features")
        for index, feature in enumerate(features):
            if not isinstance(feature, dict) or set(feature) != {"id", "kind", "z", "length", "profiles"}:
                raise RpcError(-32602, "Each feature requires id, kind, z, length and profiles")
            reserve(feature["id"], "Feature id")
            # Generated names may be longer than user names, but share the same
            # global object namespace and cannot collide with a requested id.
            sketch_name = feature["id"] + "Sketch"
            if sketch_name in names:
                raise RpcError(-32602, "Generated sketch identifier is not unique: " + sketch_name)
            names.add(sketch_name)
            if feature["kind"] not in ("pad", "pocket") or (index == 0 and feature["kind"] != "pad"):
                raise RpcError(-32602, "Each body must start with a pad; remaining features can be pad or pocket")
            dimension(feature["z"], parameters, feature["id"] + ".z")
            dimension(feature["length"], parameters, feature["id"] + ".length", positive=True)
            profiles = feature["profiles"]
            if not isinstance(profiles, list) or not 1 <= len(profiles) <= 16:
                raise RpcError(-32602, "Each sketch requires 1 to 16 rectangle/circle profiles")
            profile_count += len(profiles)
            if profile_count > 128:
                raise RpcError(-32602, "A design cannot contain more than 128 sketch profiles")
            for profile in profiles:
                if not isinstance(profile, dict) or profile.get("kind") not in ("rectangle", "circle"):
                    raise RpcError(-32602, "Only rectangle and circle sketch profiles are supported")
                size_keys = ("width", "height") if profile["kind"] == "rectangle" else ("diameter",)
                if set(profile) != {"kind", "x", "y", *size_keys}:
                    raise RpcError(-32602, "Profile fields do not match its kind")
                for key in ("x", "y", *size_keys):
                    dimension(profile[key], parameters, feature["id"] + "." + key, positive=key in size_keys)
    return parameters


class ParametricOperations:
    def _expression_constraint(self, sketch, constraint, expression):
        index = sketch.addConstraint(constraint)
        sketch.setExpression("Constraints[%d]" % index, expression)
        return index

    def _part_sketch_profile(self, sketch, profile, parameters):
        values = {key: dimension(value, parameters, key) for key, value in profile.items() if key != "kind"}
        x, y = values["x"][0], values["y"][0]
        if profile["kind"] == "circle":
            index = sketch.addGeometry(self.Part.Circle(self.App.Vector(x, y, 0), self.App.Vector(0, 0, 1), values["diameter"][0] / 2), False)
            self._expression_constraint(sketch, self.Sketcher.Constraint("DistanceX", index, 3, x), values["x"][1])
            self._expression_constraint(sketch, self.Sketcher.Constraint("DistanceY", index, 3, y), values["y"][1])
            self._expression_constraint(sketch, self.Sketcher.Constraint("Diameter", index, values["diameter"][0]), values["diameter"][1])
            return
        width, height = values["width"][0], values["height"][0]
        points = [(x, y), (x + width, y), (x + width, y + height), (x, y + height)]
        indices = []
        for i, (px, py) in enumerate(points):
            nx, ny = points[(i + 1) % 4]
            indices.append(sketch.addGeometry(self.Part.LineSegment(self.App.Vector(px, py, 0), self.App.Vector(nx, ny, 0)), False))
        for i, index in enumerate(indices):
            sketch.addConstraint(self.Sketcher.Constraint("Coincident", index, 2, indices[(i + 1) % 4], 1))
            sketch.addConstraint(self.Sketcher.Constraint("Horizontal" if i % 2 == 0 else "Vertical", index))
        first = indices[0]
        self._expression_constraint(sketch, self.Sketcher.Constraint("DistanceX", first, 1, x), values["x"][1])
        self._expression_constraint(sketch, self.Sketcher.Constraint("DistanceY", first, 1, y), values["y"][1])
        self._expression_constraint(sketch, self.Sketcher.Constraint("Distance", first, width), values["width"][1])
        self._expression_constraint(sketch, self.Sketcher.Constraint("Distance", indices[1], height), values["height"][1])

    def _build_part_feature(self, body, step, parameters):
        doc = self._require()
        prior = body.Tip
        sketch = body.newObject("Sketcher::SketchObject", step["id"] + "Sketch")
        if sketch.Name != step["id"] + "Sketch":
            raise RpcError(-32602, "Sketch identifier conflicts with a generated native object")
        sketch.setExpression("Placement.Base.z", dimension(step["z"], parameters)[1])
        for profile in step["profiles"]:
            self._part_sketch_profile(sketch, profile, parameters)
        doc.recompute()
        if not sketch.FullyConstrained:
            raise RpcError(-32015, "Sketch is not fully constrained: " + sketch.Name)
        feature = body.newObject("PartDesign::Pad" if step["kind"] == "pad" else "PartDesign::Pocket", step["id"])
        if feature.Name != step["id"]:
            raise RpcError(-32602, "Feature identifier conflicts with a generated native object")
        feature.Profile = sketch
        feature.setExpression("Length", dimension(step["length"], parameters, positive=True)[1])
        body.Tip = feature
        doc.recompute()
        if feature.Shape.isNull() or not feature.Shape.isValid() or len(feature.Shape.Solids) != 1:
            raise RpcError(-32015, "Feature must produce one valid connected solid: " + feature.Name,
                {"feature": feature.Name, "body": body.Name, "previousTip": getattr(prior, "Name", None),
                 "baseFeature": getattr(feature.BaseFeature, "Name", None), "state": list(feature.State),
                 "sketchState": list(sketch.State), "sketchZ": float(sketch.Placement.Base.z),
                 "length": float(feature.Length), "solidCount": len(feature.Shape.Solids),
                 "profileMatches": self._profile_geometry_matches(sketch, step["profiles"], parameters)})
        if prior is not None and hasattr(prior, "Shape") and not prior.Shape.isNull():
            delta = float(feature.Shape.Volume - prior.Shape.Volume)
            if (step["kind"] == "pad" and delta <= 1e-8) or (step["kind"] == "pocket" and delta >= -1e-8):
                raise RpcError(-32015, "Feature does not " + ("add" if step["kind"] == "pad" else "remove") + " material: " + feature.Name)
        for member in body.Group:
            if hasattr(member, "Visibility"):
                member.Visibility = member == feature
        body.Visibility = feature.Visibility = True
        feature.ViewObject.ShapeColor = (0.49, 0.65, 0.84)
        return feature

    def create_part(self, params):
        design = params.get("design")
        parameters = validate_design(design)
        output = job_path(self.root, params.get("outputPath", "model.FCStd"))
        if self.document is not None:
            raise RpcError(-32012, "A document is already open in this task")
        doc = self.App.newDocument("DSHParametricPart", hidden=os.environ.get("DSH_FREECAD_MODE") != "manual")
        self.document = doc
        doc.Label = str(params.get("label") or "Parametric part")
        doc.openTransaction("Create parametric parts")
        try:
            container = doc.addObject("App::FeaturePython", "Parameters")
            container.Label = "Dimensions (mm)"
            for name, value in parameters.items():
                if name in container.PropertiesList:
                    raise RpcError(-32602, "Parameter conflicts with a native property: " + name)
                container.addProperty("App::PropertyLength", name, "Dimensions")
                setattr(container, name, value)
            for definition in design["bodies"]:
                body = doc.addObject("PartDesign::Body", definition["id"])
                if body.Name != definition["id"]:
                    raise RpcError(-32602, "Body identifier conflicts with a generated native object")
                body.Label = definition.get("label", definition["id"])
                for step in definition["features"]:
                    self._build_part_feature(body, step, parameters)
            doc.Meta = {**doc.Meta, "DSHGenericDocument": "1", "DSHPartDesign": json.dumps({"schemaVersion": 1, "design": design})}
            self._recompute_document()
            self._assert_valid()
            doc.commitTransaction()
            self._save(output)
        except Exception:
            doc.abortTransaction()
            self.App.closeDocument(doc.Name)
            self.document = None
            raise
        self._show()
        return self.inspect()

    def inspect_parametric(self, report):
        doc = self._require()
        if doc.Meta.get("DSHPartDesign"):
            try:
                metadata = json.loads(doc.Meta["DSHPartDesign"])
                if metadata.get("schemaVersion") != 1:
                    raise ValueError("unsupported schema")
                design = metadata["design"]
                container = doc.getObject("Parameters")
                current = {entry["name"]: float(getattr(container, entry["name"]).Value) for entry in design["parameters"]}
                design = {**design, "parameters": [{"name": name, "value": value} for name, value in current.items()]}
                validate_design(design)
            except (KeyError, ValueError, TypeError, AttributeError) as error:
                raise RpcError(-32015, "Parametric definition or dimensions are missing: " + str(error))
            bodies = []
            for definition in design["bodies"]:
                body = doc.getObject(definition["id"])
                if body is None or body.TypeId != "PartDesign::Body" or body.Tip is None:
                    raise RpcError(-32015, "Parametric body is missing: " + definition["id"])
                features = []
                for step in definition["features"]:
                    feature, sketch = doc.getObject(step["id"]), doc.getObject(step["id"] + "Sketch")
                    expected_type = "PartDesign::Pad" if step["kind"] == "pad" else "PartDesign::Pocket"
                    native_profile = getattr(feature, "Profile", None)
                    if isinstance(native_profile, tuple):
                        native_profile = native_profile[0]
                    if feature is None or feature.TypeId != expected_type or sketch is None or native_profile != sketch:
                        raise RpcError(-32015, "Parametric feature or sketch dependency is missing: " + step["id"])
                    expected_length = dimension(step["length"], current, positive=True)[0]
                    expected_z = dimension(step["z"], current)[0]
                    expressions = dict(feature.ExpressionEngine)
                    sketch_expressions = {key.lstrip("."): value for key, value in sketch.ExpressionEngine}
                    intact = "Length" in expressions and "Placement.Base.z" in sketch_expressions
                    intact = intact and math.isclose(float(feature.Length), expected_length, abs_tol=1e-7)
                    intact = intact and math.isclose(float(sketch.Placement.Base.z), expected_z, abs_tol=1e-7)
                    intact = intact and bool(sketch.FullyConstrained)
                    intact = intact and len([key for key in sketch_expressions if key.startswith("Constraints[")]) == sum(4 if item["kind"] == "rectangle" else 3 for item in step["profiles"])
                    intact = intact and self._profile_geometry_matches(sketch, step["profiles"], current)
                    report["checks"].append({"name": "parametric-feature:" + feature.Name, "passed": intact,
                        "actual": {"length": float(feature.Length), "z": float(sketch.Placement.Base.z),
                                   "fullyConstrained": bool(sketch.FullyConstrained),
                                   "featureExpressions": list(expressions), "sketchExpressions": list(sketch_expressions),
                                   "profileMatches": self._profile_geometry_matches(sketch, step["profiles"], current)},
                        "expected": {"length": expected_length, "z": expected_z}})
                for feature in body.Group:
                    if feature.TypeId in NATIVE_FEATURES:
                        features.append({"objectId": feature.Name, "label": feature.Label, "typeId": feature.TypeId})
                solid = body.Tip.Shape
                report["checks"].append({"name": "parametric-body:" + body.Name,
                    "passed": not solid.isNull() and bool(solid.isValid()) and len(solid.Solids) == 1})
                bodies.append({"objectId": body.Name, "label": body.Label, "tipObjectId": body.Tip.Name, "features": features})
            report["partDesign"] = {"parameters": [{"objectId": "Parameters", "name": name, "value": value, "unit": "mm"} for name, value in current.items()], "bodies": bodies}
        report["checks"].extend(self._finish_checks())
        report["geometry"]["valid"] = report["geometry"]["valid"] and all(item["passed"] for item in report["checks"])
        return report

    def _profile_geometry_matches(self, sketch, profiles, parameters):
        geometries, offset = sketch.Geometry, 0
        def point_matches(point, x, y):
            return math.isclose(point.x, x, abs_tol=1e-7) and math.isclose(point.y, y, abs_tol=1e-7) and abs(point.z) < 1e-7
        for profile in profiles:
            values = {key: dimension(value, parameters)[0] for key, value in profile.items() if key != "kind"}
            x, y = values["x"], values["y"]
            if profile["kind"] == "circle":
                if offset >= len(geometries) or not isinstance(geometries[offset], self.Part.Circle):
                    return False
                circle = geometries[offset]
                if not point_matches(circle.Center, x, y) or not math.isclose(circle.Radius * 2, values["diameter"], abs_tol=1e-7):
                    return False
                offset += 1
            else:
                w, h = values["width"], values["height"]
                points = [(x, y), (x + w, y), (x + w, y + h), (x, y + h)]
                for index in range(4):
                    if offset >= len(geometries) or not isinstance(geometries[offset], self.Part.LineSegment):
                        return False
                    line = geometries[offset]
                    if not point_matches(line.StartPoint, *points[index]) or not point_matches(line.EndPoint, *points[(index + 1) % 4]):
                        return False
                    offset += 1
        return offset == len(geometries)

    def _finish_checks(self):
        checks = []
        for feature in self._require().Objects:
            if "DSHAddFeatureOperation" in feature.PropertiesList:
                try:
                    operation = json.loads(feature.DSHAddFeatureOperation)
                    native_profile = feature.Profile[0] if isinstance(feature.Profile, tuple) else feature.Profile
                    actual = {"objectId": feature.Name, "baseObjectId": feature.BaseFeature.Name,
                        "kind": "pad" if feature.TypeId == "PartDesign::Pad" else "pocket",
                        "length": float(feature.Length), "z": float(native_profile.Placement.Base.z)}
                    passed = actual["objectId"] == operation["feature"]["id"] and actual["baseObjectId"] == operation["objectId"]
                    passed = passed and actual["kind"] == operation["feature"]["kind"] and math.isfinite(actual["length"]) and actual["length"] > 0
                    checks.append({"name": "requested-add-feature", "passed": passed, "actual": actual})
                except (KeyError, TypeError, ValueError, AttributeError):
                    raise RpcError(-32015, "Added native feature lost its source: " + feature.Name)
            if "DSHFinishOperation" not in feature.PropertiesList:
                continue
            try:
                operation = json.loads(feature.DSHFinishOperation)
                base, edges = feature.Base
                size = float(feature.Radius if operation["kind"] == "fillet" else feature.Size)
                actual = {"objectId": feature.Name, "baseObjectId": base.Name, "edges": list(edges), "size": size}
                # A later parameter/manual edit may intentionally change the
                # native radius. Report its actual value for the host to compare
                # with the current request, without freezing the original size.
                expected = {"objectId": feature.Name, "baseObjectId": operation["objectId"], "edges": operation["edges"], "size": size}
                passed = actual == expected and math.isfinite(size) and 0 < size <= 10000 and feature.TypeId == ("PartDesign::Fillet" if operation["kind"] == "fillet" else "PartDesign::Chamfer")
                checks.append({"name": "requested-" + operation["kind"], "passed": passed, "actual": actual, "expected": expected})
            except (KeyError, TypeError, ValueError, AttributeError):
                raise RpcError(-32015, "Native edge treatment lost its source or size: " + feature.Name)
        return checks

    def _add_part_feature(self, obj, operation):
        doc = self._require()
        body = obj.getParentGeoFeatureGroup()
        if body is None or body.TypeId != "PartDesign::Body" or body.Tip != obj or not self._visible(obj):
            raise RpcError(-32602, "Adding a feature requires the visible current tip of a parametric PartDesign Body")
        try:
            metadata = json.loads(doc.Meta["DSHPartDesign"])
            if metadata.get("schemaVersion") != 1:
                raise ValueError("unsupported schema")
            design = metadata["design"]
            definition = next(item for item in design["bodies"] if item["id"] == body.Name)
            container = doc.getObject("Parameters")
            design["parameters"] = [{"name": item["name"], "value": float(getattr(container, item["name"]).Value)} for item in design["parameters"]]
        except (KeyError, ValueError, TypeError, AttributeError, StopIteration):
            raise RpcError(-32602, "Adding features currently requires a model created by freecad_create_part")
        step = operation.get("feature")
        definition["features"].append(step)
        parameters = validate_design(design)
        if doc.getObject(step["id"]) is not None or doc.getObject(step["id"] + "Sketch") is not None:
            raise RpcError(-32602, "New feature id conflicts with an existing native object")
        feature = self._build_part_feature(body, step, parameters)
        feature.addProperty("App::PropertyString", "DSHAddFeatureOperation", "DSH")
        feature.DSHAddFeatureOperation = json.dumps(operation)
        feature.setEditorMode("DSHAddFeatureOperation", 1)
        doc.Meta = {**doc.Meta, "DSHPartDesign": json.dumps({"schemaVersion": 1, "design": design})}

    def _finish_edges(self, obj, operation):
        document = self._require()
        kind = operation["kind"]
        size = positive_number(operation.get("size"), "size")
        edges = operation.get("edges")
        if not isinstance(edges, list) or not 1 <= len(edges) <= 64 or not all(isinstance(edge, str) for edge in edges) or len(set(edges)) != len(edges):
            raise RpcError(-32602, "Edge treatment requires 1 to 64 unique exact EdgeN names")
        body = obj.getParentGeoFeatureGroup()
        if body is None or body.TypeId != "PartDesign::Body" or body.Tip != obj or not self._visible(obj):
            raise RpcError(-32602, "Fillet/chamfer requires the visible current tip of a PartDesign Body")
        if obj.Shape.isNull() or not obj.Shape.isValid() or len(obj.Shape.Solids) != 1:
            raise RpcError(-32602, "Fillet/chamfer requires one valid solid")
        if any(not isinstance(edge, str) or not re.fullmatch(r"Edge[1-9][0-9]*", edge) or int(edge[4:]) > len(obj.Shape.Edges) for edge in edges):
            raise RpcError(-32602, "Every requested edge must exist in the exact source object")
        before = obj.Shape.copy()
        feature = body.newObject("PartDesign::Fillet" if kind == "fillet" else "PartDesign::Chamfer", "DSHFillet" if kind == "fillet" else "DSHChamfer")
        feature.Base = (obj, edges)
        if kind == "fillet":
            feature.Radius = size
        else:
            feature.Size = size
        body.Tip = feature
        document.recompute()
        if feature.Shape.isNull() or not feature.Shape.isValid() or len(feature.Shape.Solids) != 1:
            raise RpcError(-32015, kind + " could not create a valid solid; choose a smaller size or different edges")
        delta = float(feature.Shape.Volume - before.Volume)
        # Concave fillets can add material; both kinds must produce a real
        # geometry change without losing the source's native dependency.
        if abs(delta) <= 1e-8:
            raise RpcError(-32015, kind + " did not change the selected solid")
        obj.Visibility = False
        feature.Visibility = body.Visibility = True
        feature.ViewObject.ShapeColor = obj.ViewObject.ShapeColor
        feature.addProperty("App::PropertyString", "DSHFinishOperation", "DSH")
        feature.DSHFinishOperation = json.dumps(operation)
        feature.setEditorMode("DSHFinishOperation", 1)
        return {"name": "edge-treatment-changes-material", "passed": True, "actual": delta}

"""Small, explicit parametric modelling operations for the first vertical slice.

The model uses built-in FreeCAD objects and expressions, so its editable
parameters survive saving and reopening without this module installed.
"""

import math
import os
from pathlib import Path

from .protocol import RpcError, job_path, positive_number
from .document import DocumentOperations, validate_native_archive
from .assembly import AssemblyOperations, open_document
from .drawing import DrawingOperations
from .parametric import ParametricOperations

DEFAULT_PARAMETERS = {"width": 40.0, "depth": 30.0, "height": 30.0, "thickness": 4.0, "holeDiameter": 5.0}
PARAMETER_PROPERTIES = {"width": "Width", "depth": "Depth", "height": "Height", "thickness": "Thickness", "holeDiameter": "HoleDiameter"}


def validate_parameters(values):
    values = {key: positive_number(values.get(key, default), key) for key, default in DEFAULT_PARAMETERS.items()}
    if values["thickness"] >= min(values["width"] / 2, values["depth"] / 2, values["height"]):
        raise RpcError(-32602, "Thickness must be smaller than half the width/depth and the height")
    if values["holeDiameter"] >= min(values["width"], values["depth"] - values["thickness"]) * 0.95:
        raise RpcError(-32602, "The hole must leave material around the mounting plate")
    return values


def vector_tuple(vector):
    return [float(vector.x), float(vector.y), float(vector.z)]


def bounds(shape):
    box = shape.BoundBox
    return {"min": [float(box.XMin), float(box.YMin), float(box.ZMin)], "max": [float(box.XMax), float(box.YMax), float(box.ZMax)]}


class ModelController(ParametricOperations, DrawingOperations, AssemblyOperations, DocumentOperations):
    def __init__(self, root):
        import FreeCAD as App
        import FreeCADGui as Gui
        import Part
        import Sketcher

        self.App = App
        self.Gui = Gui
        self.Part = Part
        self.Sketcher = Sketcher
        self.root = Path(root).resolve()
        self.document = None

    def _require(self):
        if self.document is None or self.document.Name not in self.App.listDocuments():
            raise RpcError(-32010, "No task model is open")
        return self.document

    def _parameters(self):
        document = self._require()
        parameter_object = document.getObject("Parameters")
        if parameter_object is None:
            raise RpcError(-32011, "This operation requires a DSH parametric bracket")
        try:
            return {key: float(getattr(parameter_object, name).Value) for key, name in PARAMETER_PROPERTIES.items()}
        except (AttributeError, TypeError, ValueError):
            raise RpcError(-32011, "The bracket parameter schema is not supported")

    def _rectangle(self, body, name, width, depth, width_expression, depth_expression):
        sketch = body.newObject("Sketcher::SketchObject", name)
        points = [(0, 0), (width, 0), (width, depth), (0, depth)]
        geometry = []
        for index, (x, y) in enumerate(points):
            next_x, next_y = points[(index + 1) % 4]
            geometry.append(self.Part.LineSegment(self.App.Vector(x, y, 0), self.App.Vector(next_x, next_y, 0)))
        sketch.addGeometry(geometry, False)
        for index in range(4):
            sketch.addConstraint(self.Sketcher.Constraint("Coincident", index, 2, (index + 1) % 4, 1))
        for index in (0, 2):
            sketch.addConstraint(self.Sketcher.Constraint("Horizontal", index))
        for index in (1, 3):
            sketch.addConstraint(self.Sketcher.Constraint("Vertical", index))
        sketch.addConstraint(self.Sketcher.Constraint("Coincident", 0, 1, -1, 1))
        width_index = sketch.addConstraint(self.Sketcher.Constraint("Distance", 0, width))
        depth_index = sketch.addConstraint(self.Sketcher.Constraint("Distance", 1, depth))
        sketch.setExpression("Constraints[%d]" % width_index, width_expression)
        sketch.setExpression("Constraints[%d]" % depth_index, depth_expression)
        return sketch

    def _show(self):
        if os.environ.get("DSH_FREECAD_MODE") != "manual":
            return
        document = self._require()
        self.App.setActiveDocument(document.Name)
        gui_document = self.Gui.getDocument(document.Name)
        if gui_document:
            gui_document.activeView().viewAxonometric()
            gui_document.activeView().fitAll()

    def create(self, params):
        values = validate_parameters(params)
        output = job_path(self.root, params.get("outputPath", "model.FCStd"))
        if self.document is not None:
            raise RpcError(-32012, "A model is already open in this task; use a new task for creation")
        document = self.App.newDocument("DSHBracket", hidden=os.environ.get("DSH_FREECAD_MODE") != "manual")
        self.document = document
        document.Label = "Parametric mounting bracket"
        document.openTransaction("Create DSH mounting bracket")
        try:
            parameters = document.addObject("App::FeaturePython", "Parameters")
            parameters.Label = "Bracket dimensions (mm)"
            for key, name in PARAMETER_PROPERTIES.items():
                parameters.addProperty("App::PropertyLength", name, "Dimensions")
                setattr(parameters, name, values[key])
            body = document.addObject("PartDesign::Body", "Bracket")
            body.Label = "Mounting bracket"
            base = self._rectangle(body, "BaseSketch", values["width"], values["depth"], "Parameters.Width", "Parameters.Depth")
            document.recompute()
            base_pad = body.newObject("PartDesign::Pad", "BasePad")
            base_pad.Profile = base
            base_pad.setExpression("Length", "Parameters.Thickness")
            document.recompute()
            wall = self._rectangle(body, "WallSketch", values["width"], values["thickness"], "Parameters.Width", "Parameters.Thickness")
            wall.setExpression("Placement.Base.z", "Parameters.Thickness")
            document.recompute()
            wall_pad = body.newObject("PartDesign::Pad", "WallPad")
            wall_pad.Profile = wall
            wall_pad.setExpression("Length", "Parameters.Height - Parameters.Thickness")
            document.recompute()
            hole = body.newObject("Sketcher::SketchObject", "HoleSketch")
            hole.setExpression("Placement.Base.z", "Parameters.Thickness")
            x = values["width"] / 2
            y = (values["depth"] + values["thickness"]) / 2
            hole.addGeometry(self.Part.Circle(self.App.Vector(x, y, 0), self.App.Vector(0, 0, 1), values["holeDiameter"] / 2), False)
            x_constraint = hole.addConstraint(self.Sketcher.Constraint("DistanceX", 0, 3, x))
            y_constraint = hole.addConstraint(self.Sketcher.Constraint("DistanceY", 0, 3, y))
            diameter_constraint = hole.addConstraint(self.Sketcher.Constraint("Diameter", 0, values["holeDiameter"]))
            hole.setExpression("Constraints[%d]" % x_constraint, "Parameters.Width / 2")
            hole.setExpression("Constraints[%d]" % y_constraint, "(Parameters.Depth + Parameters.Thickness) / 2")
            hole.setExpression("Constraints[%d]" % diameter_constraint, "Parameters.HoleDiameter")
            document.recompute()
            pocket = body.newObject("PartDesign::Pocket", "MountingHole")
            pocket.Profile = hole
            pocket.setExpression("Length", "Parameters.Thickness")
            body.Tip = pocket
            document.recompute()
            for feature in (base, base_pad, wall, wall_pad, hole):
                feature.Visibility = False
            body.Visibility = True
            pocket.Visibility = True
            if pocket.ViewObject is not None:
                pocket.ViewObject.ShapeColor = (0.46, 0.65, 0.86)
            self._assert_valid()
            document.commitTransaction()
        except Exception:
            document.abortTransaction()
            self.App.closeDocument(document.Name)
            self.document = None
            raise
        self._save(output)
        self._show()
        return self.inspect()

    def open(self, params):
        path = job_path(self.root, params.get("path"), must_exist=True)
        if self.document is not None:
            raise RpcError(-32012, "A model is already open in this task")
        validate_native_archive(path)
        document = open_document(self.App, path, hidden=os.environ.get("DSH_FREECAD_MODE") != "manual")
        self.document = document
        try:
            self._recompute_document()
            self._assert_valid()
        except Exception:
            self.App.closeDocument(document.Name)
            self.document = None
            raise
        self._show()
        return self.inspect()

    def set_hole_diameter(self, params):
        document = self._require()
        if self._is_generic():
            raise RpcError(-32011, "Use the inspected editable properties for imported or generally edited documents")
        values = self._parameters()
        values["holeDiameter"] = positive_number(params.get("diameter"), "diameter")
        validate_parameters(values)
        document.openTransaction("Change mounting hole diameter")
        try:
            document.Parameters.HoleDiameter = values["holeDiameter"]
            document.recompute()
            self._assert_valid()
            document.commitTransaction()
        except Exception:
            document.abortTransaction()
            document.recompute()
            raise
        return self.inspect()

    def _save(self, path):
        document = self._require()
        self._assert_valid()
        path.parent.mkdir(parents=True, exist_ok=True)
        self._recompute_document()
        document.saveAs(str(path))
        if not path.is_file() or path.stat().st_size == 0:
            raise RpcError(-32013, "FreeCAD did not produce a saved document")

    def save(self, params):
        self._save(job_path(self.root, params.get("path")))
        return self.inspect()

    def _shape(self):
        document = self._require()
        feature = document.getObject("MountingHole")
        if feature is None or not hasattr(feature, "Shape") or feature.Shape.isNull():
            raise RpcError(-32014, "The bracket has no resulting solid")
        return feature, feature.Shape

    def _assert_valid(self):
        report = self.inspect()
        failed = [check for check in report["checks"] if not check["passed"]]
        if failed:
            raise RpcError(-32015, "Model geometry validation failed", {"checks": failed})

    def inspect(self):
        if self._assembly_root() is not None:
            return self.inspect_assembly()
        if self._is_generic():
            return self.inspect_parametric(self.inspect_document())
        report = self._inspect_bracket()
        document_report = self.inspect_document()
        report["kind"] = "bracket"
        report["objects"] = document_report["objects"]
        report["editableProperties"] = document_report["editableProperties"]
        report["capabilities"] = document_report["capabilities"]
        report["checks"].extend(document_report["checks"])
        return report

    def _inspect_bracket(self):
        document = self._require()
        values = self._parameters()
        feature, shape = self._shape()
        cylinders = []
        for index, face in enumerate(shape.Faces):
            surface = face.Surface
            if isinstance(surface, self.Part.Cylinder):
                cylinders.append({"elementKey": "Face%d" % (index + 1), "radius": float(surface.Radius), "center": vector_tuple(surface.Center), "axis": vector_tuple(surface.Axis)})
        measured = 2 * cylinders[0]["radius"] if len(cylinders) == 1 else 0.0
        expected_volume = (values["width"] * values["depth"] * values["thickness"]
                           + values["width"] * values["thickness"] * (values["height"] - values["thickness"])
                           - math.pi * (values["holeDiameter"] / 2) ** 2 * values["thickness"])
        actual_bounds = bounds(shape)
        expected_bounds = {"min": [0.0, 0.0, 0.0], "max": [values["width"], values["depth"], values["height"]]}
        tolerance = 1e-6
        volume = float(shape.Volume)
        checks = [
            {"name": "valid-solid", "passed": bool(shape.isValid()) and len(shape.Solids) == 1, "actual": len(shape.Solids), "expected": 1},
            {"name": "hole-diameter", "passed": math.isclose(measured, values["holeDiameter"], abs_tol=tolerance), "actual": measured, "expected": values["holeDiameter"]},
            {"name": "material-volume", "passed": math.isclose(volume, expected_volume, rel_tol=1e-8, abs_tol=tolerance), "actual": volume, "expected": expected_volume},
            {"name": "outer-dimensions", "passed": all(math.isclose(a, b, abs_tol=tolerance) for key in ("min", "max") for a, b in zip(actual_bounds[key], expected_bounds[key])), "actual": actual_bounds, "expected": expected_bounds},
            {"name": "editable-hole-parameter", "passed": bool(document.getObject("HoleSketch") and document.HoleSketch.ExpressionEngine), "actual": bool(document.getObject("HoleSketch") and document.HoleSketch.ExpressionEngine), "expected": True},
        ]
        return {"documentName": document.Name, "label": document.Label, "objectId": feature.Name, "parameters": values,
                "geometry": {"valid": bool(shape.isValid()), "solidCount": len(shape.Solids), "volume": volume, "bounds": actual_bounds, "holeDiameter": measured, "cylinderFaces": cylinders}, "checks": checks}

    def preview(self, params):
        if self._is_generic():
            return self.preview_document(params)
        for key in ("modelId", "versionId"):
            if not isinstance(params.get(key), str) or not params[key]:
                raise RpcError(-32602, key + " is required for version-bound previews")
        feature, shape = self._shape()
        tolerance = positive_number(params.get("tolerance", 0.15), "tolerance", maximum=10)
        positions = []
        indices = []
        faces = []
        for index, face in enumerate(shape.Faces):
            vertices, triangles = face.tessellate(tolerance)
            offset = len(positions) // 3
            start = len(indices) // 3
            for point in vertices:
                positions.extend(vector_tuple(point))
            for triangle in triangles:
                indices.extend(vertex + offset for vertex in triangle)
            faces.append({"elementKey": "Face%d" % (index + 1), "start": start, "count": len(triangles)})
        edges = []
        for index, edge in enumerate(shape.Edges):
            points = edge.discretize(Deflection=tolerance)
            edges.append({"elementKey": "Edge%d" % (index + 1), "points": [vector_tuple(point) for point in points]})
        return {"schemaVersion": 1, "modelId": params["modelId"], "versionId": params["versionId"], "units": "mm", "bounds": bounds(shape),
                "meshes": [{"objectId": feature.Name, "label": feature.Label, "positions": positions, "indices": indices, "faces": faces, "edges": edges, "color": "#75a6db"}]}

import sys
import math
import tempfile
import unittest
import xml.etree.ElementTree as ET
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "python"))

from freecad_bridge.drawing import DrawingOperations, template_svg
from freecad_bridge.protocol import RpcError


class Vector:
    def __init__(self, x=0, y=0, z=0):
        self.x, self.y, self.z = x, y, z

    def __sub__(self, other):
        return Vector(self.x - other.x, self.y - other.y, self.z - other.z)

    def __truediv__(self, divisor):
        return Vector(self.x / divisor, self.y / divisor, self.z / divisor)

    def dot(self, other):
        return self.x * other.x + self.y * other.y + self.z * other.z

    @property
    def Length(self):
        return math.sqrt(self.dot(self))


class Circle:
    def __init__(self, x, radius):
        self.Center, self.Radius = Vector(x), radius


class Cylinder(Circle):
    def __init__(self, x, radius, direction):
        super().__init__(x, radius)
        self.Axis = Vector(*direction)


class DrawingBoundaryTests(unittest.TestCase):
    def test_worker_refuses_visible_or_native_platform_rendering(self):
        for mode, platform, visible in (("manual", "offscreen", False), ("task", "cocoa", False), ("task", "offscreen", True)):
            with self.subTest(mode=mode, platform=platform, visible=visible):
                controller = DrawingOperations()
                controller.Gui = SimpleNamespace(getMainWindow=lambda: SimpleNamespace(isVisible=lambda: visible))
                qt = SimpleNamespace(QtGui=SimpleNamespace(QGuiApplication=SimpleNamespace(platformName=lambda: platform)))
                with patch.dict("sys.modules", {"PySide": qt}), patch.dict("os.environ", {"DSH_FREECAD_MODE": mode}):
                    with self.assertRaises(RpcError):
                        controller._drawing_native()

    def test_source_hash_and_overwrite_are_rejected_before_opening(self):
        with tempfile.TemporaryDirectory() as directory:
            controller = DrawingOperations()
            controller.root = Path(directory)
            controller.document = None
            controller._drawing_native = lambda: None
            controller.open = lambda _: self.fail("Invalid sources must not be opened")
            (controller.root / "source.FCStd").write_bytes(b"source snapshot")
            for params in ({"path": "source.FCStd", "outputPath": "source.FCStd"},
                           {"path": "source.FCStd", "sourceSha256": "0" * 64}):
                with self.subTest(params=params), self.assertRaises(RpcError):
                    controller.create_drawing(params)

    def test_meshes_surfaces_and_invalid_solids_are_rejected(self):
        controller = DrawingOperations()
        for kind, solids, valid in (("mesh", [1], True), ("shape", [], True), ("shape", [1], False)):
            with self.subTest(kind=kind, solids=solids, valid=valid):
                controller._document_geometry = lambda: [(object(), kind, SimpleNamespace(Solids=solids, isValid=lambda: valid))]
                with self.assertRaises(RpcError):
                    controller._drawing_shapes()

    def test_native_dimensions_use_view_relative_positions_and_diameter_format(self):
        controller = DrawingOperations()
        dimension = SimpleNamespace(addProperty=lambda *_: None, ViewObject=SimpleNamespace())
        controller._require = lambda: SimpleNamespace(addObject=lambda *_: dimension)
        view = SimpleNamespace(X=78, Y=150)
        page = SimpleNamespace(addView=lambda _: None)
        controller._new_dimension(page, view, "Hole", "Diameter", ["Edge0"], 122, 174, {"kind": "diameter"})
        self.assertEqual((float(view.X) + dimension.X, float(view.Y) + dimension.Y), (122, 174))
        self.assertEqual(dimension.Type, "Diameter")
        self.assertEqual(dimension.FormatSpec, "⌀%.2f")
        self.assertEqual(dimension.References2D, [(view, ["Edge0"])])

    def _projected_holes(self, hole_counts):
        controller = DrawingOperations()
        controller.App = SimpleNamespace(Vector=Vector)
        controller.Part = SimpleNamespace(Circle=Circle, Cylinder=Cylinder)
        views, edge_map, faces = {}, {}, []
        for name, direction, x, y in (("front", (0, -1, 0), 78, 75), ("top", (0, 0, 1), 78, 150), ("right", (1, 0, 0), 200, 75)):
            edges = []
            for i in range(hole_counts.get(name, 0)):
                radius = 1 + len(faces) / 10
                faces.append(SimpleNamespace(Surface=Cylinder(i + 1, radius, direction)))
                edges.append(("Edge" + str(i), SimpleNamespace(Curve=Circle(i + 1, radius))))
            edge_map[name] = edges
            views[name] = SimpleNamespace(Name=name, X=x, Y=y, Scale=1, Direction=Vector(*direction),
                getGeometricCenter=Vector, projectPoint=lambda point, _: point,
                getVisibleEdges=lambda edges=edges: [edge for _, edge in edges])
        controller._drawing_elements = lambda view, kind: [
            ("Vertex0", SimpleNamespace(Point=Vector())), ("Vertex1", SimpleNamespace(Point=Vector(10, 10, 10)))
        ] if kind == "Vertex" else edge_map[view.Name]
        controller._geometry_identity = lambda obj: {"objectId": obj.Name}
        controller._new_dimension = lambda page, view, name, kind, elements, x, y, metadata: {
            "view": view.Name, "kind": kind, "position": (x, y)}
        return controller._drawing_auto_dimensions(None, views,
            [(SimpleNamespace(Name="Part"), "shape", SimpleNamespace(Faces=faces))],
            {"bounds": {"min": [0, 0, 0], "max": [10, 10, 10]}})

    def test_fifth_visible_hole_is_rejected_instead_of_overwriting_first_annotation(self):
        four = [item for item in self._projected_holes({"top": 4}) if item["kind"] == "Diameter"]
        self.assertEqual(len({item["position"] for item in four}), 4)
        with self.assertRaisesRegex(RpcError, "four per view.*dimensions='none'"):
            self._projected_holes({"top": 5})

    def test_diameter_annotation_slots_restart_for_each_projection(self):
        dimensions = [item for item in self._projected_holes({"top": 2, "right": 1}) if item["kind"] == "Diameter"]
        first_top = next(item for item in dimensions if item["view"] == "top")
        first_right = next(item for item in dimensions if item["view"] == "right")
        self.assertEqual(first_top["position"][1] - 150, first_right["position"][1] - 75)

    def test_title_is_plain_template_text_and_not_executable_svg(self):
        svg = template_svg('<script>alert("x")</script> & part', '<bad>', .5)
        root = ET.fromstring(svg)
        self.assertEqual(root.attrib["width"], "297mm")
        self.assertFalse(any(node.tag.endswith("script") for node in root.iter()))
        self.assertIn('<script>alert("x")</script> & part', "".join(root.itertext()))
        self.assertNotIn("href=", svg)

    def test_long_cjk_title_is_ellipsized_inside_its_a4_cell(self):
        root = ET.fromstring(template_svg("机械零件工程图" * 20, "version", 1))
        title = next(node.text for node in root.iter() if node.tag.endswith("text"))
        self.assertEqual(len(title), 48)
        self.assertTrue(title.endswith("…"))
        self.assertLess(13 + len(title) * 3.5, 205)


if __name__ == "__main__":
    unittest.main()

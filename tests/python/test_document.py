import sys
import tempfile
import unittest
import zipfile
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "python"))

from freecad_bridge.document import DocumentOperations, canonical_format, finite_vector, property_is_read_only, validate_native_archive
from freecad_bridge.protocol import RpcError, job_path
from freecad_bridge.model import ModelController


class DocumentBoundaryTests(unittest.TestCase):
    def test_background_operations_do_not_touch_gui_views(self):
        controller = ModelController.__new__(ModelController)
        controller._require = lambda: self.fail("Background work must not activate a GUI document")
        with patch.dict("os.environ", {}, clear=True):
            controller._show()
        with patch.dict("os.environ", {"DSH_FREECAD_MODE": "task"}):
            controller._show()

    def test_added_features_leave_bracket_specific_validation(self):
        names = ["Parameters", "Bracket", "BaseSketch", "BasePad", "WallSketch", "WallPad", "HoleSketch", "MountingHole"]
        objects = {name: SimpleNamespace(Name=name, TypeId="Part::Feature", ViewObject=SimpleNamespace(Visibility=True),
                                        getParentGeoFeatureGroup=lambda: None) for name in names}
        objects["Parameters"].PropertiesList = ["Width", "Depth", "Height", "Thickness", "HoleDiameter"]
        body = objects["Bracket"]
        body.TypeId = "PartDesign::Body"
        body.Tip = objects["MountingHole"]
        body.Placement = "identity"
        for name in ("BaseSketch", "WallSketch", "HoleSketch"):
            objects[name].TypeId = "Sketcher::SketchObject"
        objects["XY_Plane"] = SimpleNamespace(Name="XY_Plane", TypeId="App::Plane")
        document = SimpleNamespace(Meta={}, Objects=list(objects.values()), getObject=lambda name: objects.get(name))
        controller = DocumentOperations()
        controller._require = lambda: document
        controller.App = SimpleNamespace(Placement=lambda: "identity")
        self.assertFalse(controller._is_generic())
        document.Objects.append(SimpleNamespace(Name="Fillet", TypeId="PartDesign::Fillet"))
        self.assertTrue(controller._is_generic())
        document.Objects.pop()
        body.Placement = "translated"
        self.assertTrue(controller._is_generic())

    def test_origin_planes_are_not_model_geometry_but_finite_part_surfaces_are(self):
        shape = SimpleNamespace(isNull=lambda: False, Faces=[object()])
        objects = [SimpleNamespace(Name="XY_Plane", TypeId="App::Plane", Shape=shape),
                   SimpleNamespace(Name="Surface", TypeId="Part::Plane", Shape=shape)]
        controller = DocumentOperations()
        controller._require = lambda: SimpleNamespace(Objects=objects)
        controller._visible = lambda _: True
        controller._world_geometry = lambda _, geometry: geometry
        self.assertEqual([item.Name for item, _, _ in controller._document_geometry()], ["Surface"])

    def test_part_container_aggregate_is_skipped_without_deduplicating_its_children(self):
        shape = SimpleNamespace(isNull=lambda: False, Faces=[object()])
        first = SimpleNamespace(Name="First", TypeId="Part::Feature", Shape=shape)
        second = SimpleNamespace(Name="Second", TypeId="Part::Feature", Shape=shape)
        parent = SimpleNamespace(Name="ImportedPart", TypeId="App::Part", Shape=shape, Group=[first, second])
        controller = DocumentOperations()
        controller._require = lambda: SimpleNamespace(Objects=[parent, first, second])
        controller._visible = lambda _: True
        transformed = []
        def world(obj, geometry):
            transformed.append(obj.Name)
            return geometry
        controller._world_geometry = world
        self.assertEqual([obj.Name for obj, _, _ in controller._document_geometry()], ["First", "Second"])
        self.assertEqual(transformed, ["First", "Second"])

    def test_property_editor_mode_supports_runtime_named_flags_and_legacy_masks(self):
        for mode, expected in (([], False), (["ReadOnly"], True), (["Hidden"], False), (0, False), (1, True), (3, True)):
            with self.subTest(mode=mode):
                self.assertEqual(property_is_read_only(SimpleNamespace(getEditorMode=lambda _: mode), "Length"), expected)

    def test_import_extensions_are_explicit_and_task_paths_stay_contained(self):
        with tempfile.TemporaryDirectory() as directory, tempfile.TemporaryDirectory() as outside:
            root = Path(directory).resolve()
            (root / "external").symlink_to(outside, target_is_directory=True)
            self.assertEqual(job_path(root, "source.STP", extensions=["stp"]), root / "source.STP")
            for name in ("../source.stp", "external/source.stp", "macro.py"):
                with self.subTest(name=name), self.assertRaises(RpcError):
                    job_path(root, name, extensions=["stp"])
            with self.assertRaises(RpcError):
                job_path(root, "source.stp")  # Existing save/open APIs remain FCStd-only.

    def test_format_aliases_and_vectors_reject_invalid_values(self):
        self.assertEqual(canonical_format(".STP"), "step")
        self.assertEqual(canonical_format("IGS"), "iges")
        self.assertEqual(canonical_format("BRP"), "brep")
        for value in (None, "step.exe", "macro", ""):
            with self.subTest(value=value), self.assertRaises(RpcError):
                canonical_format(value)
        for value in ([1, 2], [True, 1, 2], [float("inf"), 1, 2], [float("nan"), 1, 2], "1,2,3"):
            with self.subTest(value=value), self.assertRaises(RpcError):
                finite_vector(value, "translation")
        self.assertEqual(finite_vector([-2, 0, 4], "translation"), [-2.0, 0.0, 4.0])

    def test_native_dependency_rejection_occurs_before_open(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "model.FCStd"
            for xml, rejected in (
                ('<Document><Properties><XLink file="../external.FCStd"/></Properties></Document>', True),
                ('<Document><Properties><XLink file="" object="Internal"/></Properties></Document>', False),
                ('<Document><Properties><Link value="BasePad"/></Properties></Document>', False),
            ):
                with zipfile.ZipFile(path, "w") as archive:
                    archive.writestr("Document.xml", xml)
                if rejected:
                    with self.assertRaisesRegex(RpcError, "external document"):
                        validate_native_archive(path)
                else:
                    validate_native_archive(path)
            path.write_text("not a FreeCAD zip")
            with self.assertRaisesRegex(RpcError, "Invalid FCStd"):
                validate_native_archive(path)

    def test_runtime_registration_and_available_module_are_both_required(self):
        controller = DocumentOperations()
        controller.document = None
        controller.App = SimpleNamespace(
            getImportType=lambda: {"STEP with colors (*.step *.stp)": ["ImportGui"], "IGES (*.igs)": "ImportGui", "OBJ (*.obj)": "Mesh"},
            getExportType=lambda: {"STEP (*.step)": "ImportGui", "OBJ (*.obj)": "Mesh"},
        )
        def module(name):
            if name == "Mesh":
                raise ImportError("Mesh module absent")
            return SimpleNamespace(insert=lambda *_: None, export=lambda *_: None)
        with patch("freecad_bridge.document.importlib.import_module", side_effect=module):
            capabilities = controller.capabilities()
        self.assertEqual(capabilities["importFormats"], ["fcstd", "step", "iges"])
        self.assertEqual(capabilities["exportFormats"], ["fcstd", "step"])
        self.assertNotIn("stl", capabilities["importFormats"])

    def test_mesh_documents_do_not_advertise_solid_operations_or_step_export(self):
        controller = DocumentOperations()
        controller.document = object()
        controller._registered_formats = lambda _: ["fcstd", "step", "iges", "brep", "stl", "obj", "3mf"]
        controller._document_geometry = lambda: [(SimpleNamespace(getParentGeoFeatureGroup=lambda: None), "mesh", object())]
        controller._editable_properties = lambda: []
        capabilities = controller.capabilities()
        self.assertEqual(capabilities["operations"], ["translate", "scale-mesh"])
        self.assertEqual(capabilities["exportFormats"], ["fcstd", "stl", "obj", "3mf"])

    def test_iges_face_mesher_fallback_preserves_cad_face_identity(self):
        def broken_mesher(_):
            raise SystemError("IGES face tessellate returned a result with an exception set")
        face = SimpleNamespace(tessellate=broken_mesher)
        shape = SimpleNamespace(tessellate=broken_mesher, Faces=[face], Edges=[],
                                BoundBox=SimpleNamespace(XMin=0, YMin=0, ZMin=0, XMax=1, YMax=1, ZMax=0))
        feature = SimpleNamespace(Name="ImportedSurface", Label="Imported surface")
        vertices = [SimpleNamespace(x=x, y=y, z=0) for x, y in ((0, 0), (1, 0), (0, 1))]
        mesh = SimpleNamespace(Topology=(vertices, [(0, 1, 2)]))
        mesher = SimpleNamespace(meshFromShape=lambda **_: mesh)
        controller = DocumentOperations()
        controller._document_geometry = lambda: [(feature, "shape", shape)]
        with patch("freecad_bridge.document.importlib.import_module", return_value=mesher):
            preview = controller.preview_document({"modelId": "model", "versionId": "version"})
        result = preview["meshes"][0]
        self.assertEqual(result["objectId"], "ImportedSurface")
        self.assertEqual(result["faces"], [{"elementKey": "Face1", "start": 0, "count": 1}])
        self.assertEqual(result["indices"], [0, 1, 2])
        self.assertEqual(result["geometryKind"], "shape")


if __name__ == "__main__":
    unittest.main()

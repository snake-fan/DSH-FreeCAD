import sys
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "python"))

from freecad_bridge.assembly import AssemblyOperations, native_without_viewproviders
from freecad_bridge.protocol import RpcError


class Object:
    def __init__(self, name, type_id="App::FeaturePython", **properties):
        self.Name, self.TypeId = name, type_id
        self.OutList = []
        self.__dict__.update(properties)


class AssemblyBoundaryTests(unittest.TestCase):
    def test_background_adapter_restores_native_callbacks_and_keeps_undo(self):
        part = SimpleNamespace(Placement="moved")

        class Joint:
            def redrawJointPlacements(self, joint):
                joint.ViewObject.Proxy.redrawJointPlacements(joint)

            def undoPreSolve(self, joint):
                part.Placement = "original"
                if joint.ViewObject:
                    joint.ViewObject.Proxy.redrawJointPlacements(joint)

        module = SimpleNamespace(Joint=Joint)
        app = SimpleNamespace(GuiUp=True)
        joint = SimpleNamespace(ViewObject=SimpleNamespace(Proxy=1))
        redraw, undo = Joint.redrawJointPlacements, Joint.undoPreSolve
        with patch.dict("os.environ", {"DSH_FREECAD_MODE": "task"}), patch(
            "freecad_bridge.assembly.importlib.import_module", return_value=module
        ):
            with self.assertRaisesRegex(RuntimeError, "test restoration"):
                with native_without_viewproviders(app):
                    self.assertFalse(app.GuiUp)
                    Joint().redrawJointPlacements(joint)
                    Joint().undoPreSolve(joint)
                    self.assertEqual(part.Placement, "original")
                    raise RuntimeError("test restoration")
        self.assertTrue(app.GuiUp)
        self.assertIs(Joint.redrawJointPlacements, redraw)
        self.assertIs(Joint.undoPreSolve, undo)
        self.assertEqual(joint.ViewObject.Proxy, 1)

    def test_manual_mode_retains_native_views(self):
        app = SimpleNamespace(GuiUp=True)
        with patch.dict("os.environ", {"DSH_FREECAD_MODE": "manual"}), patch(
            "freecad_bridge.assembly.importlib.import_module"
        ) as imported:
            with native_without_viewproviders(app):
                self.assertTrue(app.GuiUp)
            imported.assert_not_called()

    def make_assembly(self):
        document = SimpleNamespace(Objects=[])
        prototype = Object("Prototype", "PartDesign::Body", Visibility=False, Document=document)
        left = Object("Left", "App::Link", DSHInstanceId="left", LinkedObject=prototype)
        right = Object("Right", "App::Link", DSHInstanceId="right", LinkedObject=prototype)
        ground = Object("Ground", ObjectToGround=left)
        joint = Object("Joint", DSHJointId="fixed", JointType="Fixed", Detach1=False, Detach2=False,
                       Reference1=(left, ["", ""]), Reference2=(right, ["", ""]))
        group = Object("Joints", "Assembly::JointGroup", Group=[ground, joint])
        assembly = Object("Assembly", "Assembly::AssemblyObject", Group=[left, right, group], DSHGroundedInstanceId="left")
        document.Objects = [prototype, left, right, ground, joint, group, assembly]
        controller = AssemblyOperations()
        controller._require = lambda: document
        controller._assembly_root = lambda: assembly
        controller._assembly_links = lambda: {"left": left, "right": right}
        return controller, document, joint, group

    def test_extra_geometry_and_constraints_are_never_silently_omitted(self):
        for extra in (
            Object("ExtraSolid", "Part::Feature", Shape=SimpleNamespace(isNull=lambda: False, Faces=[1])),
            Object("ExtraLink", "App::Link"),
            Object("ExtraJoint", JointType="Fixed"),
            Object("ExtraGround", ObjectToGround=None),
        ):
            with self.subTest(extra=extra.Name):
                controller, document, _, _ = self.make_assembly()
                controller._validate_assembly_structure()
                document.Objects.append(extra)
                with self.assertRaises(RpcError):
                    controller._validate_assembly_structure()

    def test_detached_connectors_custom_vertex_refs_and_orphan_joints_are_rejected(self):
        for mutation in ("detach1", "detach2", "vertex", "orphan"):
            with self.subTest(mutation=mutation):
                controller, _, joint, group = self.make_assembly()
                if mutation == "detach1":
                    joint.Detach1 = True
                elif mutation == "detach2":
                    joint.Detach2 = True
                elif mutation == "vertex":
                    joint.Reference2 = (joint.Reference2[0], ["Face1", "Vertex3"])
                else:
                    group.Group.remove(joint)
                with self.assertRaises(RpcError):
                    controller._validate_assembly_structure()


if __name__ == "__main__":
    unittest.main()

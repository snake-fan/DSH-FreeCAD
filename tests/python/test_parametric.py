import copy
import sys
import unittest
from pathlib import Path
from types import SimpleNamespace

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / 'python'))
from freecad_bridge.parametric import dimension, validate_design, ParametricOperations
from freecad_bridge.protocol import RpcError


def design():
    return {'parameters': [{'name': 'Width', 'value': 80}, {'name': 'Wall', 'value': 3}],
            'bodies': [{'id': 'Case', 'features': [{'id': 'Base', 'kind': 'pad', 'z': '0', 'length': 'Wall',
                        'profiles': [{'kind': 'rectangle', 'x': '0', 'y': '-Wall', 'width': 'Width', 'height': 'Width - 2 * Wall'}]}]}]}


class ParametricBoundaryTests(unittest.TestCase):
    def test_arithmetic_compiles_only_known_parameter_references(self):
        value, expression = dimension('Width - 2 * (Wall + Wall / 2)', {'Width': 80, 'Wall': 3}, positive=True)
        self.assertEqual(value, 71)
        self.assertEqual(expression, '(((Parameters.Width / 1 mm) - (2 * ((Parameters.Wall / 1 mm) + ((Parameters.Wall / 1 mm) / 2))))) * 1 mm')
        self.assertEqual(dimension('-Wall / 2', {'Wall': 3})[0], -1.5)
        self.assertEqual(dimension('0', {})[0], 0)
        self.assertEqual(dimension('08', {})[0], 8)

    def test_dimension_millimeter_arithmetic_accepts_literal_offsets_and_flat_sums(self):
        value, native = dimension('Wall + 5', {'Wall': 3})
        self.assertEqual(value, 8)
        self.assertIn('Parameters.Wall / 1 mm', native)
        self.assertTrue(native.endswith('* 1 mm'))
        self.assertEqual(dimension('+'.join(['W'] * 32), {'W': 1})[0], 32)
        with self.assertRaises(RpcError):
            dimension('+'.join(['W'] * 33), {'W': 1})

    def test_dimension_language_rejects_execution_and_unbounded_arithmetic(self):
        for expression in ("__import__('os')", 'Width.real', 'Width[0]', 'Width ** 2', 'Width // 2', '[Width]',
                           'True', 'Unknown', 'Width / 0', '1e309', '1e13 * 0', 'Width' * 40, '0' * 129,
                           '0x10', '1_000', 'Width # comment'):
            with self.subTest(expression=expression), self.assertRaises(RpcError):
                dimension(expression, {'Width': 80})
        for expression in ('0', '-1', '10001'):
            with self.subTest(expression=expression), self.assertRaises(RpcError):
                dimension(expression, {}, positive=True)

    def test_design_validates_evaluated_geometry_and_parameter_schema(self):
        expected = {'Width': 80, 'Wall': 3}
        self.assertEqual(validate_design(design()), expected)
        for mutation in (
            lambda value: value['parameters'].append({'name': 'Width', 'value': 12}),
            lambda value: value['parameters'].append({'name': 'ExpressionEngine', 'value': 12}),
            lambda value: value['parameters'].append({'name': 'class', 'value': 12}),
            lambda value: value['parameters'][0].update(value=True),
            lambda value: value['parameters'][0].update(value=0),
            lambda value: value['parameters'][0].update(value=float('nan')),
            lambda value: value['bodies'][0]['features'][0].update(length='Width - Width'),
            lambda value: value['bodies'][0]['features'][0]['profiles'][0].update(width='Wall - Width'),
            lambda value: value['bodies'][0]['features'][0].update(z='Width * 1000'),
        ):
            value = design(); mutation(value)
            with self.subTest(value=value), self.assertRaises(RpcError):
                validate_design(value)

    def test_global_native_object_names_include_generated_sketches(self):
        for name in ('Parameters', 'Base', 'BaseSketch'):
            value = design(); second = copy.deepcopy(value['bodies'][0]); second['id'] = name
            second['features'][0]['id'] = 'OtherPad'; value['bodies'].append(second)
            with self.subTest(name=name), self.assertRaises(RpcError):
                validate_design(value)
        for bad in ('', '1Body', '../Body', 'Case.Name', 'A' * 49, '机械'):
            value = design(); value['bodies'][0]['id'] = bad
            with self.subTest(bad=bad), self.assertRaises(RpcError):
                validate_design(value)

    def test_definition_limits_and_unknown_fields_fail_before_document_creation(self):
        variants = []
        value = design(); value['bodies'][0]['features'][0]['kind'] = 'pocket'; variants.append(value)
        value = design(); value['bodies'][0]['features'][0]['profiles'] *= 17; variants.append(value)
        value = design(); value['bodies'][0]['features'][0]['profiles'][0]['radius'] = '4'; variants.append(value)
        value = design(); value['bodies'][0]['features'][0]['code'] = 'run()'; variants.append(value)
        value = design(); value['bodies'] = []; variants.append(value)
        value = design(); value['parameters'] = []; variants.append(value)
        for value in variants:
            with self.subTest(value=value), self.assertRaises(RpcError):
                validate_design(value)
        controller = ParametricOperations()
        controller.App = SimpleNamespace(newDocument=lambda *_: self.fail('Invalid input must not create a document'))
        for value in variants:
            with self.assertRaises(RpcError):
                controller.create_part({'design': value})

    def test_edge_treatment_refuses_non_body_targets_and_invalid_selections(self):
        controller = ParametricOperations()
        controller._require = lambda: SimpleNamespace()
        obj = SimpleNamespace(getParentGeoFeatureGroup=lambda: None)
        with self.assertRaisesRegex(RpcError, 'current tip'):
            controller._finish_edges(obj, {'kind': 'fillet', 'size': 1, 'edges': ['Edge1']})
        for edges in ([], ['Edge1', 'Edge1'], [{}], 'Edge1'):
            with self.subTest(edges=edges), self.assertRaises(RpcError):
                controller._finish_edges(obj, {'kind': 'fillet', 'size': 1, 'edges': edges})

    def test_native_finish_check_reads_dependency_and_size_not_cached_measurements(self):
        feature = SimpleNamespace(PropertiesList=['DSHFinishOperation'],
            DSHFinishOperation='{"kind":"fillet","objectId":"Pad","edges":["Edge1"],"size":1}',
            Base=(SimpleNamespace(Name='Pad'), ['Edge1']), Radius=1, Name='Fillet', TypeId='PartDesign::Fillet')
        controller = ParametricOperations()
        controller._require = lambda: SimpleNamespace(Objects=[feature])
        report = controller._finish_checks()[0]
        self.assertTrue(report['passed'])
        self.assertEqual(report['actual']['baseObjectId'], 'Pad')
        feature.Radius = 2
        self.assertEqual(controller._finish_checks()[0]['actual']['size'], 2)
        self.assertTrue(controller._finish_checks()[0]['passed'])
        feature.Radius = 1; feature.Base = (SimpleNamespace(Name='OtherPad'), ['Edge1'])
        self.assertFalse(controller._finish_checks()[0]['passed'])


if __name__ == '__main__':
    unittest.main()

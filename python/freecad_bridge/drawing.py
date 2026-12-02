"""Native TechDraw pages derived from an immutable, self-contained CAD version."""

import hashlib
import html
import importlib
import json
import math
import os
import time
import zipfile
from .assembly import open_document
from .document import geometry_bounds, merged_bounds, vector_tuple, validate_native_archive
from .protocol import RpcError, job_path, positive_number

VIEWS = (("front", (0, -1, 0), (1, 0, 0), 78, 75),
         ("top", (0, 0, 1), (1, 0, 0), 78, 150),
         ("right", (1, 0, 0), (0, 1, 0), 200, 75))


def close_enough(actual, expected):
    return math.isfinite(actual) and math.isclose(actual, expected, abs_tol=1e-5, rel_tol=1e-7)


def template_svg(title, version, scale):
    title = str(title)
    title = html.escape(title if len(title) <= 48 else title[:47] + "…")
    version = html.escape(str(version)[:12])
    return f'''<svg xmlns="http://www.w3.org/2000/svg" xmlns:freecad="http://www.freecadweb.org/wiki/index.php?title=Svg_Namespace" width="297mm" height="210mm" viewBox="0 0 297 210">
<g fill="none" stroke="#334155" stroke-width="0.25"><rect x="8" y="8" width="281" height="194"/><path d="M8 181H289M8 190H289M205 181V202"/></g>
<g fill="#334155" font-family="sans-serif"><text x="13" y="187" font-size="3.5">{title}</text><text x="13" y="198" font-size="3">THIRD ANGLE · mm · SOURCE {version}</text><text x="210" y="187" font-size="3">SCALE {scale:g}:1</text><text x="210" y="198" font-size="3">DSH / FreeCAD TechDraw</text><text x="65" y="177" font-size="3">FRONT</text><text x="68" y="104" font-size="3">TOP</text><text x="189" y="177" font-size="3">RIGHT</text></g></svg>'''


class DrawingOperations:
    def _drawing_native(self):
        from PySide import QtGui
        if os.environ.get("DSH_FREECAD_MODE") == "manual" or QtGui.QGuiApplication.platformName() not in ("offscreen", "minimal"):
            raise RpcError(-32050, "Drawing generation requires an isolated offscreen worker")
        if self.Gui.getMainWindow().isVisible():
            raise RpcError(-32050, "Drawing generation cannot use a visible FreeCAD window")
        importlib.import_module("TechDraw")
        return importlib.import_module("TechDrawGui")

    def _drawing_page(self):
        doc = self._require()
        if doc.Meta.get("DSHDrawingSchemaVersion") != "1":
            raise RpcError(-32050, "This file is not a supported native drawing")
        pages = [obj for obj in doc.Objects if obj.TypeId == "TechDraw::DrawPage"]
        if len(pages) != 1 or pages[0].Name != "DSHDrawingPage":
            raise RpcError(-32050, "The drawing must contain exactly its declared native page")
        return pages[0]

    def _drawing_shapes(self):
        geometry = self._document_geometry()
        if any(kind != "shape" or not shape.Solids or not shape.isValid() for _, kind, shape in geometry):
            raise RpcError(-32602, "Engineering drawings require valid CAD solids; mesh models are not supported")
        return geometry

    def _drawing_geometry_summary(self, geometry):
        return {"bounds": merged_bounds([geometry_bounds(shape) for _, _, shape in geometry]),
                "volume": sum(abs(float(solid.Volume)) for _, _, shape in geometry for solid in shape.Solids),
                "solidCount": sum(len(shape.Solids) for _, _, shape in geometry)}

    def _drawing_recompute(self):
        if self._assembly_root() is not None:
            self._solve_assembly()
        self._recompute_document()

    def _wait_drawing_views(self, views):
        from PySide import QtCore
        deadline = time.monotonic() + 30
        while time.monotonic() < deadline:
            if all(view.getVisibleEdges() and "Up-to-date" in view.State for view in views):
                return
            loop = QtCore.QEventLoop()
            QtCore.QTimer.singleShot(50, loop.quit)
            loop.exec_()
        raise RpcError(-32051, "Native TechDraw projection did not finish within 30 seconds")

    def _settle_drawing(self):
        from PySide import QtCore
        doc = self._require()
        deadline = time.monotonic() + 10
        while time.monotonic() < deadline:
            loop = QtCore.QEventLoop()
            QtCore.QTimer.singleShot(50, loop.quit)
            loop.exec_()
            self._drawing_recompute()
            dimensions = [obj for obj in doc.Objects if obj.TypeId == "TechDraw::DrawViewDimension"]
            if all("Up-to-date" in dimension.State for dimension in dimensions):
                return
        raise RpcError(-32051, "Native TechDraw dimensions did not finish recomputing")

    def _drawing_elements(self, view, kind):
        count = (len(view.getVisibleEdges()) + len(view.getHiddenEdges()) if kind == "Edge"
                 else len(view.getVisibleVertexes()) + len(view.getHiddenVertexes()))
        if count > 100000:
            raise RpcError(-32051, "This drawing has too many projected elements")
        getter = view.getEdgeBySelection if kind == "Edge" else view.getVertexBySelection
        result = []
        for index in range(count):
            name = kind + str(index)  # TechDraw's native projected selection IDs are zero-based.
            try:
                result.append((name, getter(name)))
            except (ValueError, RuntimeError):
                continue
        return result

    def _new_dimension(self, page, view, name, native_type, elements, x, y, metadata):
        dim = self._require().addObject("TechDraw::DrawViewDimension", name)
        page.addView(dim)
        dim.Type = native_type
        dim.MeasureType = "Projected"
        dim.References2D = [(view, elements)]
        dim.FormatSpec = "⌀%.2f" if native_type == "Diameter" else "%.2f"
        # Keep native annotation metrics and the exported browser SVG on the
        # same generic font; user preferences can otherwise select a CAD-only
        # font that the browser substitutes at a very different size.
        dim.ViewObject.Font = "sans-serif"
        dim.ViewObject.Fontsize = 3
        dim.ViewObject.Arrowsize = 2.5
        # Native dimensions are children of their source view. Their position
        # properties are view-relative, unlike DrawViewPart's page positions.
        dim.X, dim.Y = x - float(view.X), y - float(view.Y)
        dim.addProperty("App::PropertyString", "DSHDimension", "DSH drawing")
        dim.DSHDimension = json.dumps(metadata)
        return dim

    def _drawing_auto_dimensions(self, page, views, geometry, summary):
        dimensions = []
        specs = (("x", "front", "x", "DistanceX", 78, 43),
                 ("z", "front", "y", "DistanceY", 19, 75),
                 ("y", "right", "x", "DistanceX", 200, 43))
        for axis, view_name, screen_axis, native_type, x, y in specs:
            view = views[view_name]
            vertices = self._drawing_elements(view, "Vertex")
            if len(vertices) < 2:
                raise RpcError(-32052, "Automatic overall dimensions require projected CAD vertices; use dimensions='none'")
            first = min(vertices, key=lambda item: getattr(item[1].Point, screen_axis))
            last = max(vertices, key=lambda item: getattr(item[1].Point, screen_axis))
            span = abs(getattr(last[1].Point - first[1].Point, screen_axis))
            axis_index = "xyz".index(axis)
            expected = summary["bounds"]["max"][axis_index] - summary["bounds"]["min"][axis_index]
            if not close_enough(span, expected):
                raise RpcError(-32052, "Projected vertices do not define the complete " + axis + " extent; use dimensions='none'")
            dimensions.append(self._new_dimension(page, view, "DSHDimension" + axis.upper(), native_type,
                [first[0], last[0]], x, y, {"kind": "distance", "axis": axis}))
        cylinders = []
        for obj, _, shape in geometry:
            for index, face in enumerate(shape.Faces):
                if isinstance(face.Surface, self.Part.Cylinder):
                    cylinders.append((obj, "Face" + str(index + 1), face.Surface))
        used = set()
        for view in views.values():
            diameter_count = 0
            center = view.getGeometricCenter()
            visible_circles = [edge.Curve for edge in view.getVisibleEdges() if isinstance(edge.Curve, self.Part.Circle)]
            for edge_name, edge in self._drawing_elements(view, "Edge"):
                if not isinstance(edge.Curve, self.Part.Circle):
                    continue
                # getVisibleEdges uses scaled page coordinates with +Y down;
                # native selection getters use unscaled coordinates with +Y up.
                if not any(close_enough(float(circle.Radius) / float(view.Scale), float(edge.Curve.Radius))
                           and (self.App.Vector(circle.Center.x, -circle.Center.y, 0) / float(view.Scale) - edge.Curve.Center).Length < 1e-5
                           for circle in visible_circles):
                    continue
                # Do not attach a visible circle to an arbitrary coincident
                # component: provenance must be unique in this projection.
                matches = []
                for obj, element, surface in cylinders:
                    if abs(surface.Axis.dot(view.Direction)) < 1 - 1e-7:
                        continue
                    projected = view.projectPoint(surface.Center - center, False)
                    if close_enough(float(surface.Radius), float(edge.Curve.Radius)) and (projected - edge.Curve.Center).Length < 1e-5:
                        matches.append((obj, element))
                if len(matches) != 1 or (matches[0][0].Name, matches[0][1]) in used:
                    continue
                obj, element = matches[0]
                if diameter_count == 4:
                    raise RpcError(-32052, "Automatic diameter annotations exceed four per view on this A4 page; use dimensions='none'")
                used.add((obj.Name, element))
                provenance = {**self._geometry_identity(obj), "elementKey": element}
                metadata = {"kind": "diameter", "source": provenance, "sourceObjectName": obj.Name}
                dimensions.append(self._new_dimension(page, view, "DSHDiameter" + str(len(used)), "Diameter", [edge_name],
                    float(view.X) + 44, float(view.Y) + 24 - 12 * diameter_count, metadata))
                diameter_count += 1
        return dimensions

    def create_drawing(self, params):
        self._drawing_native()
        if self.document is not None:
            raise RpcError(-32012, "A document is already open in this task")
        path = job_path(self.root, params.get("path"), must_exist=True)
        output = job_path(self.root, params.get("outputPath", "drawing.FCStd"))
        svg = job_path(self.root, params.get("svgOutput", "drawing.svg"), extensions=["svg"])
        if output == path:
            raise RpcError(-32602, "A drawing must not overwrite its source version")
        digest = hashlib.sha256(path.read_bytes()).hexdigest()
        if digest != params.get("sourceSha256"):
            raise RpcError(-32050, "Drawing source does not match its archived SHA-256")
        source = {"modelId": params.get("sourceModelId"), "versionId": params.get("sourceVersionId"), "sha256": digest}
        if not all(isinstance(value, str) and value for value in source.values()):
            raise RpcError(-32602, "Drawing source identity is required")
        mode = params.get("dimensions", "auto")
        if mode not in ("auto", "none"):
            raise RpcError(-32602, "dimensions must be auto or none")
        self.open({"path": str(path)})
        doc = self._require()
        try:
            if any(obj.TypeId.startswith("TechDraw::") for obj in doc.Objects):
                raise RpcError(-32602, "Use a CAD model version, not an existing engineering drawing, as the source")
            geometry = self._drawing_shapes()
            summary = self._drawing_geometry_summary(geometry)
            sizes = [summary["bounds"]["max"][i] - summary["bounds"]["min"][i] for i in range(3)]
            fit = min(98 / sizes[0], 72 / sizes[1], 50 / sizes[2])
            scale = positive_number(params["scale"], "scale") if params.get("scale") is not None else next(
                (number for number in (2, 1, .5, .2, .1, .05, .02, .01, .005, .002, .001) if number <= fit), min(fit, 1))
            if scale > fit + 1e-8:
                raise RpcError(-32602, "The requested scale does not fit three views on this A4 page")
            title = str(params.get("label") or doc.Label)
            template_path = self.root / "drawing-template.svg"
            template_path.write_text(template_svg(title, source["versionId"], scale), encoding="utf-8")
            page = doc.addObject("TechDraw::DrawPage", "DSHDrawingPage")
            template = doc.addObject("TechDraw::DrawSVGTemplate", "DSHDrawingTemplate")
            template.Template = str(template_path)
            page.Template = template
            page.Scale = scale
            page.addProperty("App::PropertyString", "DSHSource", "DSH drawing")
            page.DSHSource = json.dumps(source)
            page.addProperty("App::PropertyString", "DSHDimensionMode", "DSH drawing")
            page.DSHDimensionMode = mode
            views = {}
            for name, direction, x_direction, x, y in VIEWS:
                view = doc.addObject("TechDraw::DrawViewPart", "DSHView" + name.title())
                page.addView(view)
                view.Source = [item[0] for item in geometry]
                view.Direction = self.App.Vector(*direction)
                view.XDirection = self.App.Vector(*x_direction)
                view.ScaleType = "Page"
                view.X, view.Y = x, y
                view.HardHidden = False
                view.addProperty("App::PropertyString", "DSHViewName", "DSH drawing")
                view.DSHViewName = name
                views[name] = view
            doc.Meta = {**doc.Meta, "DSHDrawingSchemaVersion": "1"}
            self._drawing_recompute()
            self._wait_drawing_views(list(views.values()))
            if mode == "auto":
                self._drawing_auto_dimensions(page, views, geometry, summary)
            self._drawing_recompute()
            self._settle_drawing()
            report = self.inspect_drawing()
            self._assert_drawing(report)
            output.parent.mkdir(parents=True, exist_ok=True)
            doc.saveAs(str(output))
            # FreeCAD's FileIncluded property must carry the template. Verify
            # the actual archive, not merely a retained absolute source path.
            with zipfile.ZipFile(output) as archive:
                if not any(name.endswith(".svg") for name in archive.namelist()):
                    raise RpcError(-32050, "FreeCAD did not embed the drawing template")
            self.export_drawing({"format": "svg", "path": str(svg)})
            return report
        except Exception:
            self.App.closeDocument(doc.Name)
            self.document = None
            raise

    def open_drawing(self, params):
        self._drawing_native()
        if self.document is not None:
            raise RpcError(-32012, "A document is already open in this task")
        path = job_path(self.root, params.get("path"), must_exist=True)
        validate_native_archive(path)
        self.document = open_document(self.App, path, hidden=True)
        try:
            self._drawing_page()
            self._drawing_recompute()
            self._wait_drawing_views([obj for obj in self.document.Objects if obj.TypeId == "TechDraw::DrawViewPart"])
            self._settle_drawing()
            report = self.inspect_drawing()
            self._assert_drawing(report)
            return report
        except Exception:
            self.App.closeDocument(self.document.Name)
            self.document = None
            raise

    def inspect_drawing(self, params=None):
        self._drawing_native()
        doc = self._require()
        page = self._drawing_page()
        geometry = self._drawing_shapes()
        summary = self._drawing_geometry_summary(geometry)
        source_objects = {obj.Name: obj for obj, _, _ in geometry}
        shapes = {obj.Name: shape for obj, _, shape in geometry}
        views = [obj for obj in doc.Objects if obj.TypeId == "TechDraw::DrawViewPart"]
        dimensions = [obj for obj in doc.Objects if obj.TypeId == "TechDraw::DrawViewDimension"]
        checks = []
        checks.append({"name": "three-native-views", "passed": len(views) == 3 and {getattr(view, "DSHViewName", "") for view in views} == {"front", "top", "right"}})
        checks.append({"name": "page-contains-all-views-and-dimensions", "passed": set(page.Views) == set(views + dimensions)})
        checks.append({"name": "self-contained-template", "passed": page.Template is not None and page.Template.Document == doc and bool(page.Template.Template)})
        view_reports, dimension_reports = [], []
        for view in views:
            spec = next((spec for spec in VIEWS if spec[0] == getattr(view, "DSHViewName", "")), None)
            passed = spec is not None and set(view.Source) == set(source_objects.values()) and not view.XSource
            passed = passed and (view.Direction - self.App.Vector(*spec[1])).Length < 1e-7 and (view.XDirection - self.App.Vector(*spec[2])).Length < 1e-7
            passed = passed and close_enough(float(view.Scale), float(page.Scale)) and bool(view.getVisibleEdges())
            checks.append({"name": "view-source-and-projection:" + view.Name, "passed": bool(passed)})
            view_reports.append({"objectId": view.Name, "name": getattr(view, "DSHViewName", ""), "direction": vector_tuple(view.Direction),
                                 "sourceObjects": [self._geometry_identity(obj) for obj in view.Source]})
        for dimension in dimensions:
            metadata = json.loads(dimension.DSHDimension)
            references = [{"objectId": obj.Name, "elementKeys": list(elements)} for obj, elements in dimension.References2D]
            value = float(dimension.getRawValue())
            view = dimension.References2D[0][0] if len(dimension.References2D) == 1 else None
            passed = view in views and math.isfinite(value) and value > 0 and not dimension.References3D
            expected_format = "⌀%.2f" if metadata["kind"] == "diameter" else "%.2f"
            passed = passed and "Up-to-date" in dimension.State and dimension.MeasureType == "Projected" and dimension.FormatSpec == expected_format
            if metadata["kind"] == "distance":
                axis_index = "xyz".index(metadata["axis"])
                expected = summary["bounds"]["max"][axis_index] - summary["bounds"]["min"][axis_index]
                expected_type = "DistanceY" if metadata["axis"] == "z" else "DistanceX"
                passed = passed and dimension.Type == expected_type and close_enough(value, expected)
            else:
                source_object = source_objects.get(metadata.get("sourceObjectName"))
                source = metadata["source"]
                passed = passed and source_object is not None and dimension.Type == "Diameter"
                if passed:
                    passed = {key: value for key, value in source.items() if key != "elementKey"} == self._geometry_identity(source_object)
                    face = shapes[source_object.Name].getElement(source["elementKey"])
                    passed = passed and isinstance(face.Surface, self.Part.Cylinder) and close_enough(value, float(face.Surface.Radius) * 2)
                    edge = view.getEdgeBySelection(references[0]["elementKeys"][0])
                    projected = view.projectPoint(face.Surface.Center - view.getGeometricCenter(), False)
                    passed = passed and isinstance(edge.Curve, self.Part.Circle) and (projected - edge.Curve.Center).Length < 1e-5
            checks.append({"name": "native-dimension:" + dimension.Name, "passed": bool(passed),
                           "actual": {"value": value, "state": dimension.State, "measureType": dimension.MeasureType,
                                      "formatSpec": dimension.FormatSpec, "references3D": bool(dimension.References3D)}})
            dimension_reports.append({"objectId": dimension.Name, "kind": metadata["kind"], **({"axis": metadata["axis"]} if "axis" in metadata else {}),
                "viewId": view.Name if view is not None else "", **({"source": metadata["source"]} if "source" in metadata else {}),
                "value": value, "unit": "mm", "nativeType": dimension.Type, "nativeReferences": references})
        expected_dimensions = {item.get("axis") for item in dimension_reports if item["kind"] == "distance"} == {"x", "y", "z"}
        checks.append({"name": "requested-dimension-mode", "passed": expected_dimensions if page.DSHDimensionMode == "auto" else not dimensions})
        invalid = [obj.Name for obj in doc.Objects if any("invalid" in str(state).lower() or "error" in str(state).lower() for state in obj.State)]
        checks.append({"name": "document-recompute", "passed": not invalid, "actual": invalid})
        checks.append({"name": "offscreen-rendering", "passed": not self.Gui.getMainWindow().isVisible()})
        return {"kind": "drawing", "source": json.loads(page.DSHSource), "sourceGeometry": summary,
                "page": {"objectId": page.Name, "width": float(page.Template.Width), "height": float(page.Template.Height), "projection": "third-angle", "scale": float(page.Scale)},
                "views": view_reports, "dimensions": dimension_reports, "checks": checks}

    def _assert_drawing(self, report):
        failed = [check for check in report["checks"] if not check["passed"]]
        if failed:
            raise RpcError(-32053, "Native drawing validation failed", {"checks": failed})

    def export_drawing(self, params):
        native = self._drawing_native()
        if params.get("format", "svg") != "svg":
            raise RpcError(-32602, "This drawing export supports SVG")
        path = job_path(self.root, params.get("path"), extensions=["svg"])
        self._assert_drawing(self.inspect_drawing())
        path.parent.mkdir(parents=True, exist_ok=True)
        page = self._drawing_page()
        # FreeCAD only attaches the template to its QGraphicsScene when the
        # native 2D page is initialized. This child MDI view lives entirely in
        # the guarded offscreen process; the main window remains hidden.
        page.ViewObject.show()
        if self.Gui.getMainWindow().isVisible():
            raise RpcError(-32050, "The drawing renderer unexpectedly showed its main window")
        native.exportPageAsSvg(page, str(path))
        # Closing its only MDI view also closes a hidden FreeCAD document.
        # Keep this offscreen child until the explicit close_document RPC.
        if not path.is_file() or path.stat().st_size < 100:
            raise RpcError(-32054, "FreeCAD did not produce an SVG page")
        return {"format": "svg", "path": str(path), "byteLength": path.stat().st_size}

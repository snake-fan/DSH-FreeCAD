/** Wire contracts shared by the DSH host, viewer and FreeCAD bridge. */
export const PROTOCOL_VERSION = 1 as const;

export interface BracketParameters {
  width: number;
  depth: number;
  height: number;
  thickness: number;
  holeDiameter: number;
}

/** Restricted arithmetic expressions in named millimeter parameters, never Python. */
export type PartDimension = string;
export type PartProfile =
  | { kind: 'rectangle'; x: PartDimension; y: PartDimension; width: PartDimension; height: PartDimension }
  | { kind: 'circle'; x: PartDimension; y: PartDimension; diameter: PartDimension };
export interface PartFeature {
  id: string;
  kind: 'pad' | 'pocket';
  /** XY sketch elevation; pads extend +Z and pockets cut -Z. */
  z: PartDimension;
  length: PartDimension;
  profiles: PartProfile[];
}
export interface PartDesignDefinition {
  parameters: { name: string; value: number }[];
  bodies: { id: string; label?: string; features: PartFeature[] }[];
}
export interface CreatePartInput {
  sessionId: string;
  title?: string;
  design: PartDesignDefinition;
  presentationTurn?: number;
  signal?: AbortSignal;
}
export interface PartDesignInspection {
  parameters: { objectId: string; name: string; value: number; unit: 'mm' }[];
  bodies: { objectId: string; label: string; tipObjectId: string;
    features: { objectId: string; label: string; typeId: string }[] }[];
}

export type Vector3Tuple = [number, number, number];
/** FreeCAD placement: millimeters and a unit quaternion in x/y/z/w order. */
export interface AssemblyPlacement {
  position: Vector3Tuple;
  rotation: [number, number, number, number];
}
export interface AssemblyEndpoint {
  instanceId: string;
  /** Omitted means the instance origin; otherwise an exact source FaceN/EdgeN. */
  elementKey?: string;
}
export interface AssemblyJoint {
  jointId: string;
  type: 'fixed' | 'revolute';
  endpointA: AssemblyEndpoint;
  endpointB: AssemblyEndpoint;
  offsetA?: AssemblyPlacement;
  offsetB?: AssemblyPlacement;
}
export interface AssemblyInstance {
  instanceId: string;
  instancePath: string;
  objectId: string;
  linkObjectId: string;
  sourceModelId: string;
  sourceVersionId: string;
  sourceSha256: string;
  placement: AssemblyPlacement;
}
export interface AssemblyInspection {
  objectId: string;
  selfContained: boolean;
  groundedInstanceId: string;
  solver: { status: string; code: number; engine: string; remainingDoF?: number };
  instances: AssemblyInstance[];
  joints: (AssemblyJoint & { residual: { position: number; axis: number; rotation?: number; passed: boolean } })[];
}
export interface CreateAssemblyInput {
  sessionId: string;
  title?: string;
  parts: { versionId: string; objectId: string; instanceId?: string; label?: string; placement?: AssemblyPlacement }[];
  groundedInstanceId?: string;
  joints: AssemblyJoint[];
  presentationTurn?: number;
  signal?: AbortSignal;
}
export interface EditAssemblyInput {
  sessionId: string;
  versionId: string;
  jointId: string;
  offsetB: AssemblyPlacement;
  /** Exact version-bound instance selection, required for assembly modifications. */
  selection: GeometryReference;
  presentationTurn?: number;
  signal?: AbortSignal;
}
export interface GeometryReference {
  modelId: string;
  versionId: string;
  objectId: string;
  instancePath?: string;
  elementType: 'object' | 'face' | 'edge';
  elementKey: string;
}

export interface PreviewMesh {
  objectId: string;
  label: string;
  instancePath?: string;
  positions: number[];
  indices: number[];
  /** Offsets/counts are triangle counts, not indices or bytes. */
  faces: { elementKey: string; start: number; count: number }[];
  edges: { elementKey: string; points: Vector3Tuple[] }[];
  color?: string;
  /** Imported meshes have no CAD face/edge identity; select the whole object. */
  geometryKind?: 'shape' | 'mesh';
}

export interface PreviewScene {
  schemaVersion: 1;
  modelId: string;
  versionId: string;
  units: 'mm';
  bounds: { min: Vector3Tuple; max: Vector3Tuple };
  meshes: PreviewMesh[];
}

export interface ModelInspection {
  kind?: 'bracket' | 'document' | 'assembly';
  documentName: string;
  label: string;
  objectId: string;
  parameters: BracketParameters | null;
  objects?: ModelObjectInspection[];
  assembly?: AssemblyInspection;
  partDesign?: PartDesignInspection;
  editableProperties?: { objectId: string; name: string; value: number; unit?: string }[];
  capabilities?: { operations: string[]; exportFormats: string[]; importFormats?: string[] };
  geometry: {
    valid: boolean;
    solidCount: number;
    volume: number;
    bounds: { min: Vector3Tuple; max: Vector3Tuple };
    holeDiameter: number | null;
    cylinderFaces: {
      objectId?: string;
      instancePath?: string;
      elementKey: string;
      radius: number;
      center: Vector3Tuple;
      axis: Vector3Tuple;
    }[];
  };
  checks: { name: string; passed: boolean; actual?: unknown; expected?: unknown }[];
}

export interface ModelObjectInspection {
  objectId: string;
  instancePath?: string;
  label: string;
  kind: 'shape' | 'mesh';
  dependencies?: string[];
  editableProperties?: { name: string; value: number; unit?: string }[];
  bounds?: { min: Vector3Tuple; max: Vector3Tuple };
  volume?: number;
  solidCount?: number;
  facetCount?: number;
}

export interface ModelCapabilities {
  importFormats: string[];
  exportFormats: string[];
  operations: string[];
}

export type ModelOperation =
  | { kind: 'set-property'; objectId: string; property: string; value: number }
  | { kind: 'translate'; objectId: string; vector: Vector3Tuple }
  | { kind: 'cut-cylinder'; objectId: string; diameter: number; depth: number; position: Vector3Tuple; direction: Vector3Tuple }
  | { kind: 'scale-mesh'; objectId: string; factor: number }
  | { kind: 'add-feature'; objectId: string; feature: PartFeature }
  | { kind: 'fillet' | 'chamfer'; objectId: string; edges: string[]; size: number };

export interface ImportModelInput {
  sessionId: string;
  /** Host resolves an authorized attachment/path; the core snapshots these bytes. */
  path: string;
  fileName?: string;
  title?: string;
  presentationTurn?: number;
  signal?: AbortSignal;
}

export interface EditModelInput {
  sessionId: string;
  versionId: string;
  operation: ModelOperation;
  selection?: GeometryReference;
  presentationTurn?: number;
  signal?: AbortSignal;
}

export interface ExportModelInput {
  sessionId: string;
  versionId: string;
  format: string;
  signal?: AbortSignal;
}

export interface ModelExport {
  exportId: string;
  sessionId: string;
  modelId: string;
  versionId: string;
  format: string;
  fileName: string;
  sha256: string;
  byteLength: number;
}

export interface ModelVersion {
  modelId: string;
  versionId: string;
  sessionId: string;
  parentVersionId: string | null;
  title: string;
  createdAt: string;
  /** Stable conversation turn owning this result and subsequent manual saves. */
  presentationTurn?: number;
  source: 'agent' | 'manual' | 'import';
  importedFrom?: { sourceId: string; fileName: string; format: string; sha256: string; byteLength: number };
  /** Outcome at publication time; isCurrent is resolved against the current pointer. */
  publication?: 'current' | 'branch' | 'conflict';
  conflictResolved?: boolean;
  isCurrent: boolean;
  inspection: ModelInspection;
}

export interface FreeCadModelPublished {
  schemaVersion: 1;
  sessionId: string;
  turn: number;
  modelId: string;
  versionId: string;
  title: string;
}

export type DrawingFormat = 'svg' | 'fcstd';
export interface DrawingInspection {
  kind: 'drawing';
  source: { modelId: string; versionId: string; sha256: string };
  sourceGeometry: { bounds: { min: Vector3Tuple; max: Vector3Tuple }; volume: number; solidCount: number };
  page: { objectId: string; width: number; height: number; projection: 'third-angle'; scale: number };
  views: { objectId: string; name: 'front' | 'top' | 'right'; direction: Vector3Tuple;
    sourceObjects: { objectId: string; instancePath?: string }[] }[];
  dimensions: { objectId: string; kind: 'diameter' | 'distance'; axis?: 'x' | 'y' | 'z'; viewId: string;
    source?: { objectId: string; elementKey?: string; instancePath?: string }; value: number; unit: 'mm';
    nativeType: string; nativeReferences: { objectId: string; elementKeys: string[] }[] }[];
  checks: { name: string; passed: boolean; actual?: unknown; expected?: unknown }[];
}
export interface DrawingRecord {
  drawingId: string;
  sessionId: string;
  sourceModelId: string;
  sourceVersionId: string;
  sourceSha256: string;
  title: string;
  createdAt: string;
  presentationTurn?: number;
  inspection: DrawingInspection;
  artifacts: Record<DrawingFormat, { fileName: string; mimeType: string; sha256: string; byteLength: number }>;
}
export interface CreateDrawingInput {
  sessionId: string;
  versionId: string;
  title?: string;
  scale?: number;
  dimensions?: 'auto' | 'none';
  presentationTurn?: number;
  signal?: AbortSignal;
}
export interface FreeCadDrawingPublished {
  schemaVersion: 1;
  kind: 'drawing';
  sessionId: string;
  drawingId: string;
  sourceModelId: string;
  sourceVersionId: string;
  title: string;
  turn?: number;
}

export interface EnvironmentStatus {
  available: boolean;
  executable: string | null;
  platform: string;
  architecture: string;
  protocolVersion: number;
  activeJobs: number;
  message: string;
  recoveryWarnings?: string[];
}

export interface CreateBracketInput extends Partial<BracketParameters> {
  sessionId: string;
  title?: string;
  presentationTurn?: number;
  signal?: AbortSignal;
}
export interface ChangeHoleInput {
  sessionId: string;
  versionId: string;
  diameter: number;
  presentationTurn?: number;
  selection?: GeometryReference;
  signal?: AbortSignal;
}

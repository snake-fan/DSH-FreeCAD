/** Wire contracts shared by the DSH host, viewer and FreeCAD bridge. */
export const PROTOCOL_VERSION = 1 as const;

export interface BracketParameters {
  width: number;
  depth: number;
  height: number;
  thickness: number;
  holeDiameter: number;
}

export type Vector3Tuple = [number, number, number];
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
  documentName: string;
  label: string;
  objectId: string;
  parameters: BracketParameters;
  geometry: {
    valid: boolean;
    solidCount: number;
    volume: number;
    bounds: { min: Vector3Tuple; max: Vector3Tuple };
    holeDiameter: number;
    cylinderFaces: {
      elementKey: string;
      radius: number;
      center: Vector3Tuple;
      axis: Vector3Tuple;
    }[];
  };
  checks: { name: string; passed: boolean; actual?: unknown; expected?: unknown }[];
}

export interface ModelVersion {
  modelId: string;
  versionId: string;
  sessionId: string;
  parentVersionId: string | null;
  title: string;
  createdAt: string;
  source: 'agent' | 'manual' | 'import';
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

export interface EnvironmentStatus {
  available: boolean;
  executable: string | null;
  platform: string;
  architecture: string;
  protocolVersion: number;
  activeJobs: number;
  message: string;
}

export interface CreateBracketInput extends Partial<BracketParameters> {
  sessionId: string;
  title?: string;
  signal?: AbortSignal;
}
export interface ChangeHoleInput {
  sessionId: string;
  versionId: string;
  diameter: number;
  selection?: GeometryReference;
  signal?: AbortSignal;
}

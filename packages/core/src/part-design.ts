import type { ModelInspection, PartDesignDefinition, PartDimension, PartFeature, PartProfile } from '../../contracts/src/index.js';

const identifier = /^[A-Za-z][A-Za-z0-9_]{0,47}$/;
const reservedParameters = new Set(['Label', 'Label2', 'ExpressionEngine', 'Visibility', 'Placement', 'Shape', 'Proxy', 'PropertiesList', 'TypeId', 'Name', 'State']);
const expressionKeywords = new Set(['False', 'None', 'True', 'and', 'as', 'assert', 'async', 'await', 'break', 'class', 'continue', 'def', 'del', 'elif', 'else', 'except', 'finally', 'for', 'from', 'global', 'if', 'import', 'in', 'is', 'lambda', 'nonlocal', 'not', 'or', 'pass', 'raise', 'return', 'try', 'while', 'with', 'yield']);
const finite = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value);
const close = (a: number, b: number) => finite(a) && finite(b) && Math.abs(a - b) <= 1e-7 * Math.max(1, Math.abs(b));
const record = (value: unknown): value is Record<string, unknown> => Boolean(value && typeof value === 'object' && !Array.isArray(value));
const arithmetic = (value: number) => {
  if (!finite(value) || Math.abs(value) > 1e12) throw new Error('Dimension expression must produce finite numbers within the arithmetic limit');
  return value;
};

/** Parse only a small arithmetic language. Never evaluate JavaScript or FreeCAD expressions from callers. */
export function evaluateDimension(value: PartDimension, parameters: ReadonlyMap<string, number>): number {
  if (typeof value !== 'string' || !value.trim() || value.length > 128) throw new Error('Dimension expressions must contain 1–128 characters');
  const tokens: string[] = [];
  const pattern = /\s*((?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?|[A-Za-z][A-Za-z0-9_]*|[()+\-*/])/y;
  let offset = 0;
  while (offset < value.length) {
    if (!value.slice(offset).trim()) break;
    pattern.lastIndex = offset;
    const match = pattern.exec(value);
    if (!match) throw new Error('Dimensions allow only numbers, parameter names, + - * / and parentheses');
    tokens.push(match[1]); offset = pattern.lastIndex;
    if (tokens.length > 64) throw new Error('Dimension expression is too complex');
  }
  let cursor = 0;
  const atom = (depth: number): number => {
    if (depth > 16) throw new Error('Dimension expression is too deeply nested');
    const token = tokens[cursor++];
    if (token === '+' || token === '-') return (token === '-' ? -1 : 1) * atom(depth + 1);
    if (token === '(') {
      const result = sum(depth + 1);
      if (tokens[cursor++] !== ')') throw new Error('Dimension expression has unbalanced parentheses');
      return result;
    }
    if (!token || token === ')' || token === '*' || token === '/') throw new Error('Dimension expression is incomplete');
    if (/^[A-Za-z]/.test(token)) {
      if (!parameters.has(token)) throw new Error(`Unknown dimension parameter: ${token}`);
      return parameters.get(token)!;
    }
    const number = Number(token);
    return arithmetic(number);
  };
  const product = (depth: number): number => {
    let value = atom(depth);
    while (tokens[cursor] === '*' || tokens[cursor] === '/') {
      const operation = tokens[cursor++], right = atom(depth);
      if (operation === '/' && Math.abs(right) < 1e-15) throw new Error('Dimension expression divides by zero');
      value = arithmetic(operation === '*' ? value * right : value / right);
    }
    return value;
  };
  const sum = (depth: number): number => {
    let value = product(depth);
    while (tokens[cursor] === '+' || tokens[cursor] === '-') {
      const operation = tokens[cursor++], right = product(depth);
      value = arithmetic(operation === '+' ? value + right : value - right);
    }
    return value;
  };
  const result = sum(0);
  if (cursor !== tokens.length || !finite(result)) throw new Error('Invalid dimension expression');
  return result;
}

const fields = (value: Record<string, unknown>, allowed: string[]) => {
  if (Object.keys(value).some(key => !allowed.includes(key))) throw new Error('Unknown field in parametric design');
};

function claimIdentifier(identities: Set<string>, name: unknown, generated = false): void {
  if (typeof name !== 'string' || !(generated ? /^[A-Za-z][A-Za-z0-9_]{0,53}$/ : identifier).test(name) || identities.has(name)) throw new Error('Body, feature and generated sketch identifiers must be valid and globally unique');
  identities.add(name);
}

function validateFeature(feature: PartFeature, parameters: ReadonlyMap<string, number>, identities: Set<string>): number {
  if (!record(feature)) throw new Error('Invalid PartDesign feature');
  fields(feature, ['id', 'kind', 'z', 'length', 'profiles']);
  claimIdentifier(identities, feature.id); claimIdentifier(identities, `${feature.id}Sketch`, true);
  if (feature.kind !== 'pad' && feature.kind !== 'pocket') throw new Error('Parametric features currently support pad and pocket');
  const dimension = (expression: unknown, positive = false) => {
    const measured = evaluateDimension(expression as string, parameters);
    if (Math.abs(measured) > 10000 || (positive && measured <= 0)) throw new Error(positive ? 'Feature lengths must be greater than zero and at most 10000 mm' : 'Sketch coordinates must stay within ±10000 mm');
  };
  dimension(feature.z); dimension(feature.length, true);
  if (!Array.isArray(feature.profiles) || feature.profiles.length < 1 || feature.profiles.length > 16) throw new Error('Each feature needs 1–16 closed rectangle or circle profiles');
  for (const profile of feature.profiles as PartProfile[]) {
    if (!record(profile)) throw new Error('Invalid sketch profile');
    dimension(profile.x); dimension(profile.y);
    if (profile.kind === 'rectangle') {
      fields(profile, ['kind', 'x', 'y', 'width', 'height']); dimension(profile.width, true); dimension(profile.height, true);
    } else if (profile.kind === 'circle') {
      fields(profile, ['kind', 'x', 'y', 'diameter']); dimension(profile.diameter, true);
    } else throw new Error('Sketch profiles must be rectangles or circles');
  }
  return feature.profiles.length;
}

/** Bound and snapshot the whole recipe before starting any CAD process. */
export function validatePartDesign(value: PartDesignDefinition): PartDesignDefinition {
  if (!record(value)) throw new Error('A structured parametric design is required');
  fields(value, ['parameters', 'bodies']);
  if (!Array.isArray(value.parameters) || value.parameters.length < 1 || value.parameters.length > 32) throw new Error('Use 1–32 named millimeter parameters');
  if (!Array.isArray(value.bodies) || value.bodies.length < 1 || value.bodies.length > 8) throw new Error('Use 1–8 PartDesign bodies');
  const parameters = new Map<string, number>();
  for (const parameter of value.parameters) {
    if (!record(parameter)) throw new Error('Invalid design parameter');
    fields(parameter, ['name', 'value']);
    if (typeof parameter.name !== 'string' || !identifier.test(parameter.name) || parameters.has(parameter.name) || reservedParameters.has(parameter.name) || expressionKeywords.has(parameter.name)) throw new Error('Parameter names must be unique nonreserved ASCII identifiers of at most 48 characters');
    if (!finite(parameter.value) || parameter.value <= 0 || parameter.value > 10000) throw new Error('Parameter values must be greater than zero and at most 10000 mm');
    parameters.set(parameter.name, parameter.value);
  }
  const objectIds = new Set(['Parameters']);
  let profileCount = 0;
  for (const body of value.bodies) {
    if (!record(body)) throw new Error('Invalid PartDesign body');
    fields(body, ['id', 'label', 'features']); claimIdentifier(objectIds, body.id);
    if (body.label !== undefined && (typeof body.label !== 'string' || !body.label.trim() || body.label.length > 120)) throw new Error('Body labels must contain 1–120 characters');
    if (!Array.isArray(body.features) || body.features.length < 1 || body.features.length > 32 || body.features[0]?.kind !== 'pad') throw new Error('Each body needs 1–32 features and must start with a pad');
    for (const feature of body.features as PartFeature[]) {
      profileCount += validateFeature(feature, parameters, objectIds);
      if (profileCount > 128) throw new Error('A parametric design can contain at most 128 profiles');
    }
  }
  return structuredClone(value);
}

export function validateAdditionalFeature(report: ModelInspection, objectId: string, feature: PartFeature): void {
  assertPartDesignInspection(report);
  const design = report.partDesign!, target = design.bodies.find(body => body.tipObjectId === objectId);
  const object = report.objects?.find(object => object.objectId === objectId);
  if (!target || !object || object.kind !== 'shape' || object.solidCount !== 1) throw new Error('Additional features require the exact visible tip of a plugin-created parametric body');
  if (target.features.length >= 32) throw new Error('A body can contain at most 32 native features');
  const identities = new Set(['Parameters']);
  for (const body of design.bodies) {
    identities.add(body.objectId);
    for (const saved of body.features) { identities.add(saved.objectId); identities.add(`${saved.objectId}Sketch`); }
  }
  for (const object of report.objects ?? []) identities.add(object.objectId);
  validateFeature(feature, new Map(design.parameters.map(parameter => [parameter.name, parameter.value])), identities);
}

/** Verify native identity and measured parameter values after saving and reopening. */
export function assertPartDesignInspection(report: ModelInspection, expected?: PartDesignDefinition): void {
  const design = report.partDesign;
  if (!design || report.kind !== 'document' || !Array.isArray(design.parameters) || !design.parameters.length || !Array.isArray(design.bodies) || !design.bodies.length) throw new Error('Saved model has no native parametric feature tree');
  const parameters = new Set<string>(), objects = new Set<string>();
  for (const parameter of design.parameters) {
    if (parameter.objectId !== 'Parameters' || !identifier.test(parameter.name) || reservedParameters.has(parameter.name) || expressionKeywords.has(parameter.name) || parameter.unit !== 'mm' || !finite(parameter.value) || parameter.value <= 0 || parameter.value > 10000 || parameters.has(parameter.name)) throw new Error('Saved design parameters are invalid');
    parameters.add(parameter.name);
    const editable = report.editableProperties?.find(property => property.objectId === 'Parameters' && property.name === parameter.name);
    if (!editable || !close(editable.value, parameter.value)) throw new Error('A design parameter is missing or no longer editable');
  }
  for (const body of design.bodies) {
    if (!identifier.test(body.objectId) || objects.has(body.objectId) || !body.features?.length) throw new Error('Saved body identity or feature tree is invalid');
    objects.add(body.objectId);
    for (const feature of body.features) {
      if (!/^[A-Za-z][A-Za-z0-9_]*$/.test(feature.objectId) || objects.has(feature.objectId) || !['PartDesign::Pad', 'PartDesign::Pocket', 'PartDesign::Fillet', 'PartDesign::Chamfer'].includes(feature.typeId)) throw new Error('Saved native feature identity or type is invalid');
      objects.add(feature.objectId);
    }
    if (body.features.at(-1)?.objectId !== body.tipObjectId) throw new Error('Saved body tip is not its final native feature');
  }
  if (!expected) return;
  if (design.parameters.length !== expected.parameters.length || design.bodies.length !== expected.bodies.length || report.geometry.solidCount !== expected.bodies.length || report.objects?.length !== expected.bodies.length) throw new Error('Saved parametric model has missing or unexpected parameters, bodies or solids');
  for (const parameter of expected.parameters) {
    const actual = design.parameters.find(candidate => candidate.name === parameter.name);
    if (!actual || !close(actual.value, parameter.value)) throw new Error('Saved design parameter differs from the request');
  }
  for (const body of expected.bodies) {
    const actual = design.bodies.find(candidate => candidate.objectId === body.id);
    if (!actual || actual.tipObjectId !== body.features.at(-1)!.id || actual.features.length !== body.features.length) throw new Error('Saved parametric body or feature is missing');
    for (const [index, feature] of body.features.entries()) {
      const saved = actual.features[index];
      if (saved.objectId !== feature.id || saved.typeId !== (feature.kind === 'pad' ? 'PartDesign::Pad' : 'PartDesign::Pocket')) throw new Error('Saved native feature differs from the requested recipe');
    }
    const geometry = report.objects.find(object => object.objectId === actual.tipObjectId);
    if (!geometry || geometry.kind !== 'shape' || geometry.solidCount !== 1 || !finite(geometry.volume) || geometry.volume <= 0) throw new Error('A parametric body has no visible valid single solid');
  }
}

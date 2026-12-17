import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

const SHEET_NAME = "dev-os-design.generated.css";
const RESOLVER_VERSION = "1.0.0";
const SHIPPED_VARIATIONS = ["console", "editorial", "kinetic", "precision"];
const AXIS_KEYS = [
  "mode",
  "density",
  "accent-hue",
  "radius-scale",
  "contrast-boost",
  "type-base-nudge",
  "motion-scale",
  "neutral-tint",
];
// Declarations rejected when declared as JSON null (present-but-invalid;
// manager ruling L6-F1). `spacing-base-unit-px: null` is excluded only
// because its own typed check already fails it closed
// (invalid-spacing-base-unit); its behavior is unchanged. Manager ruling
// OQ-1 (task shipped-visual-02) extends the same present-but-invalid
// posture to the nested tier: overlay sections, overlay role deltas,
// overlay delta components, and namespace role/icon lists declared as
// JSON null all fail closed with the same named reason.
const NULL_REJECTED_DECLARATIONS = ["variation", "axes", "flags", "overlay", "namespaces"];

function requireNotNullNested(present, value, declaration) {
  if (present && value === null) {
    fail("null-profile-declaration", {
      declaration,
      hint: "null is not absence; omit the key to accept the default",
    });
  }
}
const RAMP_STEPS = ["micro", "xs", "sm", "base", "lg", "xl", "2xl", "3xl"];
const WEIGHT_STEPS = ["normal", "medium", "strong", "display"];
const LEADING_STEPS = ["tight", "ui", "body", "reader"];
const RADIUS_NAMES = ["none", "xs", "sm", "md", "lg", "xl", "full"];
const MOTION_STEPS = ["instant", "fast", "base", "slow", "slower"];
const NAME_RE = /^[a-z][a-z0-9-]*$/;
const NAMESPACE_RE = /^[a-z][a-z0-9-]{0,31}$/;

export class ResolveError extends Error {
  constructor(reason, detail) {
    super(reason);
    this.reason = reason;
    this.detail = detail;
  }
}

export function fail(reason, detail) {
  throw new ResolveError(reason, detail);
}

// --- formatting -----------------------------------------------------------

function round4(n) {
  return Math.round(n * 10000) / 10000;
}

function fmt(n) {
  return String(round4(n));
}

function px(n) {
  return `${fmt(n)}px`;
}

function len(n) {
  return n === 0 ? "0" : `${fmt(n)}px`;
}

function fontStackCss(stack) {
  return stack
    .map((family) => (family.includes(" ") ? `"${family}"` : family))
    .join(", ");
}

function oklchPair(light, dark) {
  const one = (v) => `oklch(${fmt(v.L)} ${fmt(v.C)} ${fmt(v.H)})`;
  return `light-dark(${one(light)}, ${one(dark)})`;
}

function alphaPair(alphaLight, alphaDark) {
  return `light-dark(rgb(0 0 0 / ${fmt(alphaLight)}), rgb(0 0 0 / ${fmt(alphaDark)}))`;
}

function sha256(buf) {
  return `sha256:${crypto.createHash("sha256").update(buf).digest("hex")}`;
}

export function readJsonFile(filePath, unreadableReason, parseReason) {
  let raw;
  try {
    raw = fs.readFileSync(filePath);
  } catch (error) {
    fail(unreadableReason, { path: path.basename(filePath), error: error.code ?? String(error) });
  }
  let data;
  try {
    data = JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(raw));
  } catch (error) {
    fail(parseReason, { path: path.basename(filePath), error: String(error.message) });
  }
  return { data, digest: sha256(raw) };
}

function requirePath(root, dotted, rootLabel) {
  let node = root;
  for (const part of dotted.split(".")) {
    if (node === null || typeof node !== "object" || !(part in node)) {
      fail("unresolvable-role", { missing: `${rootLabel}:${dotted}` });
    }
    node = node[part];
  }
  return node;
}

// --- asset validation -----------------------------------------------------

function requireModePair(entry, label, { withChroma }) {
  for (const mode of ["light", "dark"]) {
    const v = entry?.[mode];
    if (v === null || typeof v !== "object" || typeof v.L !== "number") {
      fail("single-mode-value", { role: label, missingMode: mode });
    }
    if (withChroma && typeof v.C !== "number") {
      fail("single-mode-value", { role: label, missingMode: `${mode}.C` });
    }
  }
}

function validateCore(core) {
  const label = "core.tokens.json";
  for (const slot of [
    "accent-text",
    "accent-solid",
    "on-accent",
    "accent-solid-hover",
    "accent-solid-active",
    "accent-subtle-bg",
    "accent-border",
    "focus-ring",
  ]) {
    const value = requirePath(core, `accent.${slot}.$value`, label);
    requireModePair(value, slot, { withChroma: true });
  }
  requirePath(core, "focus-recipe.$value.layers", label);
  const registry = requirePath(core, "accent-hue-registry.$value", label);
  if (Object.keys(registry).length !== 8) {
    fail("unresolvable-role", { missing: `${label}:accent-hue-registry (8 hues)` });
  }
  requirePath(core, "status.centers.$value", label);
  requirePath(core, "status.band-half-width-deg.$value", label);
  requirePath(core, "status.min-accent-distance-deg.$value", label);
  for (const slot of ["status-text", "status-subtle-bg", "status-border"]) {
    requireModePair(requirePath(core, `status.slots.${slot}.$value`, label), slot, {
      withChroma: true,
    });
  }
  for (const slot of ["status-solid", "on-status"]) {
    const value = requirePath(core, `status.slots.${slot}.$value`, label);
    requireModePair(value.default, `${slot}.default`, { withChroma: true });
    requireModePair(value.warning, `${slot}.warning`, { withChroma: true });
  }
  const steps = requirePath(core, "spacing.steps.$value", label);
  if (!Array.isArray(steps) || steps.length !== 16) {
    fail("unresolvable-role", { missing: `${label}:spacing.steps (16 steps)` });
  }
  requirePath(core, "spacing.base-unit-default-px.$value", label);
  for (const key of [
    "declarations",
    "axes",
    "flags",
    "defaults",
    "overlay-clamps",
    "radius-scale-factors",
    "type-ramp-floors",
    "motion-scale-factors",
    "cjk-capable-families",
    "generic-families",
  ]) {
    requirePath(core, `profile-schema.${key}.$value`, label);
  }
}

function validateVariation(asset, id) {
  const label = `${id}.tokens.json`;
  requirePath(asset, "type.stacks.sans.$value", label);
  requirePath(asset, "type.stacks.mono.$value", label);
  const ramp = requirePath(asset, "type.ramp-px.$value", label);
  for (const step of RAMP_STEPS) {
    if (typeof ramp[step] !== "number") {
      fail("unresolvable-role", { missing: `${label}:type.ramp-px.${step}` });
    }
  }
  const weights = requirePath(asset, "type.weights.$value", label);
  for (const step of WEIGHT_STEPS) {
    if (typeof weights[step] !== "number") {
      fail("unresolvable-role", { missing: `${label}:type.weights.${step}` });
    }
  }
  requirePath(asset, "type.display-tracking-em.$value", label);
  const leadings = requirePath(asset, "type.line-heights.$value", label);
  for (const step of LEADING_STEPS) {
    if (typeof leadings[step] !== "number") {
      fail("unresolvable-role", { missing: `${label}:type.line-heights.${step}` });
    }
  }
  requirePath(asset, "density.default.$value", label);
  const clampRow = requirePath(asset, "density.clamp-row.$value", label);
  for (const [step, geometry] of Object.entries(clampRow)) {
    for (const key of ["rowPx", "controlPx", "panelPaddingPx"]) {
      if (typeof geometry[key] !== "number") {
        fail("unresolvable-role", { missing: `${label}:density.clamp-row.${step}.${key}` });
      }
    }
  }
  requirePath(asset, "density.floors.$value", label);
  requirePath(asset, "radius.base-px.$value", label);
  const scale = requirePath(asset, "radius.scale-px.$value", label);
  if (!Array.isArray(scale) || scale.length !== RADIUS_NAMES.length) {
    fail("unresolvable-role", { missing: `${label}:radius.scale-px (7 steps)` });
  }
  requirePath(asset, "radius.clamp.$value", label);
  requirePath(asset, "contrast.$value", label);
  requirePath(asset, "accent-behavior.$value", label);
  const durations = requirePath(asset, "motion.durations-ms.$value", label);
  for (const step of MOTION_STEPS) {
    if (typeof durations[step] !== "number") {
      fail("unresolvable-role", { missing: `${label}:motion.durations-ms.${step}` });
    }
  }
  requirePath(asset, "motion.easing.$value.primary", label);
  requirePath(asset, "chrome-weight.$value", label);
  requirePath(asset, "surface.$value", label);
  requirePath(asset, "neutrals.tint-chroma.$value", label);
  const fills = requirePath(asset, "neutrals.fills.$value", label);
  for (const name of ["fill-0", "fill-1"]) {
    if (!(name in fills)) fail("unresolvable-role", { missing: `${label}:neutrals.fills.${name}` });
  }
  for (const [name, value] of Object.entries(fills)) {
    requireModePair(value, name, { withChroma: false });
  }
  const texts = requirePath(asset, "neutrals.texts.$value", label);
  for (const name of ["text-primary", "text-secondary", "text-muted"]) {
    if (!(name in texts)) fail("unresolvable-role", { missing: `${label}:neutrals.texts.${name}` });
  }
  for (const [name, value] of Object.entries(texts)) {
    requireModePair(value, name, { withChroma: false });
  }
  const borders = requirePath(asset, "neutrals.borders.$value", label);
  for (const name of ["border-hairline", "border-strong"]) {
    if (!(name in borders)) {
      fail("unresolvable-role", { missing: `${label}:neutrals.borders.${name}` });
    }
  }
  for (const [name, value] of Object.entries(borders)) {
    requireModePair(value, name, { withChroma: false });
  }
  const levels = requirePath(asset, "elevation.levels.$value", label);
  for (const level of ["0", "1", "2", "3", "4"]) {
    const entry = levels[level];
    if (!entry || typeof entry.fill !== "string" || !entry.shadow) {
      fail("unresolvable-role", { missing: `${label}:elevation.levels.${level}` });
    }
    if (!(entry.fill in fills)) {
      fail("unresolvable-role", { missing: `${label}:elevation.levels.${level}.fill=${entry.fill}` });
    }
    for (const layer of entry.shadow.layers ?? []) {
      if (typeof layer.alphaLight !== "number" || typeof layer.alphaDark !== "number") {
        fail("single-mode-value", { role: `elevation.levels.${level}.shadow` });
      }
    }
  }
  const scrim = requirePath(asset, "elevation.scrim.$value", label);
  if (typeof scrim.alphaLight !== "number" || typeof scrim.alphaDark !== "number") {
    fail("single-mode-value", { role: "elevation.scrim" });
  }
}

// --- profile validation ---------------------------------------------------

function circularDistance(a, b) {
  const d = Math.abs(a - b) % 360;
  return Math.min(d, 360 - d);
}

function validateProfileShape(profile, schema) {
  if (profile === null || typeof profile !== "object" || Array.isArray(profile)) {
    fail("profile-not-an-object", {});
  }
  const allowed = new Set(schema.declarations);
  for (const key of Object.keys(profile)) {
    if (!allowed.has(key)) fail("unknown-profile-key", { key });
  }
  // Present-but-invalid fails closed (extension-point contract): a declared
  // key carrying JSON null is present AND invalid. It never silently
  // resolves as absence to the DN-7 default — omitting the key is how a
  // profile accepts the default.
  for (const key of NULL_REJECTED_DECLARATIONS) {
    if (key in profile && profile[key] === null) {
      fail("null-profile-declaration", {
        declaration: key,
        hint: "null is not absence; omit the key to accept the DN-7 default",
      });
    }
  }
}

function resolveAxes(profile, schema, variationId, variationAsset, core) {
  const declared = profile.axes ?? {};
  if (declared === null || typeof declared !== "object" || Array.isArray(declared)) {
    fail("invalid-axis-value", { axis: "axes", value: declared });
  }
  for (const key of Object.keys(declared)) {
    if (!AXIS_KEYS.includes(key)) fail("unknown-axis-key", { axis: key });
  }
  const defaults = schema.defaults.axes;
  const axes = {};
  for (const key of AXIS_KEYS) {
    axes[key] = key in declared ? declared[key] : defaults[key];
  }

  const enumsFor = {
    mode: schema.axes.mode,
    density: schema.axes.density,
    "radius-scale": schema.axes["radius-scale"],
    "contrast-boost": schema.axes["contrast-boost"],
    "type-base-nudge": schema.axes["type-base-nudge"],
    "motion-scale": schema.axes["motion-scale"],
    "neutral-tint": schema.axes["neutral-tint"],
  };
  for (const [axis, allowed] of Object.entries(enumsFor)) {
    if (!allowed.includes(axes[axis])) {
      if (axis === "density") {
        fail("unknown-density-step", { density: axes.density, variation: variationId });
      }
      fail("invalid-axis-value", { axis, value: axes[axis] });
    }
  }
  // Density must be a step of the variation's own clamp row.
  const clampRow = variationAsset.density["clamp-row"].$value;
  if (!(axes.density in clampRow)) {
    fail("unknown-density-step", {
      density: axes.density,
      variation: variationId,
      permitted: Object.keys(clampRow),
    });
  }

  // Accent hue: a registry name, or a custom hue at >= 20 degrees circular
  // distance from every status hue center (4.1).
  const registry = core["accent-hue-registry"].$value;
  const centers = core.status.centers.$value;
  const minDistance = core.status["min-accent-distance-deg"].$value;
  const declaredHue = axes["accent-hue"];
  let hueDeg;
  let customHue = false;
  if (typeof declaredHue === "string") {
    if (!(declaredHue in registry)) {
      fail("invalid-accent-hue", { "accent-hue": declaredHue, registry: Object.keys(registry) });
    }
    hueDeg = registry[declaredHue];
  } else if (typeof declaredHue === "number" && Number.isFinite(declaredHue)) {
    hueDeg = ((declaredHue % 360) + 360) % 360;
    customHue = true;
  } else {
    fail("invalid-accent-hue", { "accent-hue": declaredHue });
  }
  for (const [status, center] of Object.entries(centers)) {
    const distance = circularDistance(hueDeg, center);
    if (distance < minDistance) {
      fail("accent-hue-too-close-to-status", {
        "accent-hue": hueDeg,
        status,
        center,
        distance: round4(distance),
        minimum: minDistance,
      });
    }
  }

  // Neutral tint lock (6.1): a variation may lock the axis; an explicit
  // conflicting declaration fails closed, an absent one resolves to the
  // locked value.
  const locked = variationAsset.neutrals["tint-locked"]?.$value;
  if (locked !== undefined) {
    if ("neutral-tint" in declared && declared["neutral-tint"] !== locked) {
      fail("neutral-tint-locked", { variation: variationId, locked, declared: declared["neutral-tint"] });
    }
    axes["neutral-tint"] = locked;
  }

  // Type-base nudge floors (IC-11 via the core schema): no step below the
  // minimum, body never below the effective minimum.
  const nudge = axes["type-base-nudge"];
  const floors = schema["type-ramp-floors"];
  const ramp = variationAsset.type["ramp-px"].$value;
  for (const step of RAMP_STEPS) {
    const nudged = ramp[step] + nudge;
    if (nudged < floors.minStepPx) {
      fail("type-base-nudge-below-floor", {
        step,
        nudged,
        minStepPx: floors.minStepPx,
        variation: variationId,
      });
    }
  }
  if (ramp.base + nudge < floors.minBodyEffectivePx) {
    fail("type-base-nudge-below-floor", {
      step: "base",
      nudged: ramp.base + nudge,
      minBodyEffectivePx: floors.minBodyEffectivePx,
    });
  }

  return { axes, hueDeg, customHue };
}

function resolveFlags(profile, schema) {
  const flags = profile.flags ?? schema.defaults.flags;
  if (!Array.isArray(flags)) fail("invalid-flags", { flags });
  const seen = new Set();
  for (const flag of flags) {
    if (!schema.flags.includes(flag)) fail("unknown-flag", { flag, permitted: schema.flags });
    if (seen.has(flag)) fail("duplicate-flag", { flag });
    seen.add(flag);
  }
  return [...flags].sort();
}

function resolveNamespaces(profile) {
  const namespaces = profile.namespaces ?? [];
  if (!Array.isArray(namespaces)) fail("invalid-namespaces", { namespaces });
  for (const entry of namespaces) {
    if (entry === null || typeof entry !== "object" || Array.isArray(entry)) fail("invalid-namespaces", { entry });
    for (const key of Object.keys(entry)) {
      if (!["namespace", "roles", "icons"].includes(key)) fail("unknown-namespace-declaration", { declaration: key });
    }
    if (typeof entry.namespace !== "string" || !NAMESPACE_RE.test(entry.namespace)) {
      fail("invalid-namespaces", { namespace: entry.namespace });
    }
    for (const listKey of ["roles", "icons"]) {
      requireNotNullNested(
        listKey in entry,
        entry[listKey],
        `namespaces.${entry.namespace}.${listKey}`,
      );
      const list = entry[listKey] ?? [];
      if (!Array.isArray(list)) fail("invalid-namespaces", { namespace: entry.namespace, [listKey]: list });
      for (const name of list) {
        if (typeof name !== "string" || !NAME_RE.test(name)) {
          fail("invalid-namespaces", { namespace: entry.namespace, name });
        }
      }
    }
  }
  return namespaces.map((entry) => ({
    namespace: entry.namespace,
    roles: [...(entry.roles ?? [])],
    icons: [...(entry.icons ?? [])],
  }));
}

function resolveSpacingUnit(profile, schema) {
  const defaultU = schema.defaults["spacing-base-unit-px"];
  if (!("spacing-base-unit-px" in profile)) return { u: defaultU, declaredNonDefault: false };
  const u = profile["spacing-base-unit-px"];
  if (typeof u !== "number" || !Number.isFinite(u) || u <= 0) {
    fail("invalid-spacing-base-unit", { "spacing-base-unit-px": u });
  }
  return { u, declaredNonDefault: u !== defaultU };
}

function resolveOverlay(profile, schema, overlayableColorRoles, variationAsset) {
  const overlay = profile.overlay ?? {};
  if (overlay === null || typeof overlay !== "object" || Array.isArray(overlay)) {
    fail("invalid-overlay", { overlay });
  }
  for (const key of Object.keys(overlay)) {
    if (key !== "color" && key !== "font") fail("unknown-overlay-section", { section: key });
  }
  requireNotNullNested("color" in overlay, overlay.color, "overlay.color");
  requireNotNullNested("font" in overlay, overlay.font, "overlay.font");
  const clamps = schema["overlay-clamps"];
  const color = overlay.color ?? {};
  if (color === null || typeof color !== "object") fail("invalid-overlay", { color });
  for (const [role, delta] of Object.entries(color)) {
    requireNotNullNested(true, delta, `overlay.color.${role}`);
    if (!overlayableColorRoles.has(role)) fail("unknown-overlay-role", { role });
    if (typeof delta === "object") {
      for (const component of ["dL", "dC"]) {
        requireNotNullNested(
          component in delta,
          delta[component],
          `overlay.color.${role}.${component}`,
        );
      }
    }
    const dL = delta?.dL ?? 0;
    const dC = delta?.dC ?? 0;
    if (typeof dL !== "number" || typeof dC !== "number") {
      fail("overlay-delta-out-of-bounds", { role, dL, dC });
    }
    if (Math.abs(dL) > clamps.color.maxDeltaL || Math.abs(dC) > clamps.color.maxDeltaC) {
      fail("overlay-delta-out-of-bounds", {
        role,
        dL,
        dC,
        maxDeltaL: clamps.color.maxDeltaL,
        maxDeltaC: clamps.color.maxDeltaC,
      });
    }
  }
  const font = overlay.font ?? {};
  if (font === null || typeof font !== "object") fail("invalid-overlay", { font });
  const stacks = variationAsset.type.stacks;
  for (const [role, stack] of Object.entries(font)) {
    if (!(role in stacks)) fail("unknown-overlay-role", { role: `font.${role}` });
    if (!Array.isArray(stack) || stack.length === 0 || stack.some((f) => typeof f !== "string")) {
      fail("invalid-overlay", { font: role });
    }
    const generic = schema["generic-families"];
    if (!generic.includes(stack[stack.length - 1])) {
      fail("font-stack-missing-generic", { role, stack, genericFamilies: generic });
    }
    const cjk = schema["cjk-capable-families"];
    const shipped = stacks[role].$value;
    const shippedHasCjk = shipped.some((f) => cjk.includes(f));
    if (shippedHasCjk && !stack.some((f) => cjk.includes(f))) {
      fail("font-stack-missing-cjk-fallback", { role, stack });
    }
  }
  return { color, font };
}

// --- resolution -----------------------------------------------------------

export function readProfileBytes(raw) {
  if (raw.length > 2 * 1024 * 1024) fail("profile-too-large", {});
  try { return { data: JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(raw)), digest: sha256(raw) }; }
  catch { fail("profile-parse-failed", {}); }
}

export function resolveProfile(profileRead, tokensDirectory, readAsset = readJsonFile) {
  const profile = profileRead.data;

  const coreRead = readAsset(
    path.join(tokensDirectory, "core.tokens.json"),
    "asset-unreadable",
    "asset-parse-failed",
  );
  const core = coreRead.data;
  validateCore(core);
  const schema = {
    declarations: core["profile-schema"].declarations.$value,
    axes: core["profile-schema"].axes.$value,
    flags: core["profile-schema"].flags.$value,
    defaults: core["profile-schema"].defaults.$value,
    "overlay-clamps": core["profile-schema"]["overlay-clamps"].$value,
    "radius-scale-factors": core["profile-schema"]["radius-scale-factors"].$value,
    "type-ramp-floors": core["profile-schema"]["type-ramp-floors"].$value,
    "motion-scale-factors": core["profile-schema"]["motion-scale-factors"].$value,
    "cjk-capable-families": core["profile-schema"]["cjk-capable-families"].$value,
    "generic-families": core["profile-schema"]["generic-families"].$value,
  };

  validateProfileShape(profile, schema);

  const variationId = profile.variation ?? schema.defaults.variation;
  if (typeof variationId !== "string" || !SHIPPED_VARIATIONS.includes(variationId)) {
    fail("unknown-variation", { variation: variationId, shipped: SHIPPED_VARIATIONS });
  }
  const variationRead = readAsset(
    path.join(tokensDirectory, `${variationId}.tokens.json`),
    "asset-unreadable",
    "asset-parse-failed",
  );
  const variation = variationRead.data;
  validateVariation(variation, variationId);

  // Radius sanity: the variation's own as-designed base must sit inside its
  // own declared clamp range (structural check; class 4).
  const radiusClamp = variation.radius.clamp.$value;
  const radiusBase = variation.radius["base-px"].$value;
  const [radiusMin, radiusMax] = radiusClamp.baseRangePx;
  if (radiusBase < radiusMin || radiusBase > radiusMax) {
    fail("radius-base-out-of-clamp", {
      variation: variationId,
      basePx: radiusBase,
      baseRangePx: radiusClamp.baseRangePx,
    });
  }

  const { axes, hueDeg, customHue } = resolveAxes(profile, schema, variationId, variation, core);
  const flags = resolveFlags(profile, schema);
  const namespaces = resolveNamespaces(profile);
  const { u, declaredNonDefault: nonDefaultU } = resolveSpacingUnit(profile, schema);

  // Roles and layers.
  const roles = new Map(); // name -> { value, winningLayer, source }
  const flagSet = new Set(flags);
  const tint = axes["neutral-tint"];
  const tintChroma = tint === "subtle" ? variation.neutrals["tint-chroma"].$value : 0;
  const neutralsUseHue = tintChroma > 0;
  const neutralHue = neutralsUseHue ? hueDeg : 0;

  const overlayableColorRoles = new Set();
  const fills = variation.neutrals.fills.$value;
  const texts = variation.neutrals.texts.$value;
  const borders = variation.neutrals.borders.$value;
  for (const slot of Object.keys(core.accent)) {
    if (core.accent[slot].$value) overlayableColorRoles.add(slot);
  }
  for (const status of Object.keys(core.status.centers.$value)) {
    for (const slot of ["text", "solid", "on", "subtle-bg", "border"]) {
      overlayableColorRoles.add(`status-${status}-${slot}`);
    }
  }
  for (const name of Object.keys(fills)) overlayableColorRoles.add(name);
  for (const name of Object.keys(texts)) overlayableColorRoles.add(name);
  for (const name of Object.keys(borders)) overlayableColorRoles.add(name);

  const overlay = resolveOverlay(profile, schema, overlayableColorRoles, variation);

  function overlayDelta(role) {
    return overlay.color[role] ?? null;
  }

  function addRole(name, value, layer, source) {
    roles.set(name, { value, winningLayer: layer, source });
  }

  function colorValue(role, light, dark) {
    const delta = overlayDelta(role);
    const apply = (v) => ({
      L: round4(v.L + (delta?.dL ?? 0)),
      C: Math.max(0, round4(v.C + (delta?.dC ?? 0))),
      H: v.H,
    });
    const layer = delta ? "project" : null;
    return { css: oklchPair(apply(light), apply(dark)), overlaid: layer === "project" };
  }

  // Spacing scale (IC-8): formulas over u, never fixed px.
  const spacingLayer = nonDefaultU ? "project" : "default";
  const spacingSource = nonDefaultU ? "profile" : "core";
  for (const step of core.spacing.steps.$value) {
    addRole(step.token, px(round4(step.multiplier * u)), spacingLayer, spacingSource);
  }

  // Density geometry: row and control heights stay pinned px at every u;
  // panel padding re-derives as its scale step (IC-8).
  const geometry = variation.density["clamp-row"].$value[axes.density];
  addRole("row-height", px(geometry.rowPx), "default", "variation");
  addRole("control-height", px(geometry.controlPx), "default", "variation");
  const paddingMultiplier = geometry.panelPaddingPx / core.spacing["base-unit-default-px"].$value;
  const onScale = core.spacing.steps.$value.some((s) => s.multiplier === paddingMultiplier);
  if (!onScale) {
    fail("panel-padding-off-scale", {
      variation: variationId,
      density: axes.density,
      panelPaddingPx: geometry.panelPaddingPx,
    });
  }
  addRole(
    "panel-padding",
    px(round4(paddingMultiplier * u)),
    nonDefaultU ? "project" : "default",
    nonDefaultU ? "profile" : "variation",
  );

  // Type.
  for (const [roleName, stackEntry] of Object.entries(variation.type.stacks)) {
    const swapped = overlay.font[roleName];
    addRole(
      `font-${roleName}`,
      fontStackCss(swapped ?? stackEntry.$value),
      swapped ? "project" : "default",
      swapped ? "profile" : "variation",
    );
  }
  const nudge = axes["type-base-nudge"];
  const nudgeLayer = nudge === 0 ? "default" : "project";
  for (const step of RAMP_STEPS) {
    addRole(
      `text-${step}`,
      px(variation.type["ramp-px"].$value[step] + nudge),
      nudgeLayer,
      nudge === 0 ? "variation" : "profile",
    );
  }
  for (const step of WEIGHT_STEPS) {
    addRole(`weight-${step}`, fmt(variation.type.weights.$value[step]), "default", "variation");
  }
  const baseTracking = variation.type["display-tracking-em"].$value;
  const tracking = flagSet.has("accessible-text-face") ? 0.02 : baseTracking;
  addRole("tracking-display", `${fmt(tracking)}em`, "default", "variation");
  const leadingDelta = flagSet.has("accessible-text-face") ? 0.1 : 0;
  for (const step of LEADING_STEPS) {
    addRole(
      `leading-${step}`,
      fmt(variation.type["line-heights"].$value[step] + leadingDelta),
      "default",
      "variation",
    );
  }
  const numeralsDefault = variation.type["numerals-default"]?.$value === "tabular";
  addRole(
    "numerals",
    numeralsDefault || flagSet.has("tabular-numerals") ? "tabular-nums" : "normal",
    "default",
    "variation",
  );
  const measure = variation.density["content-measure-max-ch"]?.$value;
  if (typeof measure === "number") {
    addRole("measure-max", `${fmt(measure)}ch`, "default", "variation");
  }

  // Radius: scale factor, base clamp, whole-scale rescale (5.2-5.5 clamp rows).
  const factor = schema["radius-scale-factors"][axes["radius-scale"]];
  const scaledBase = radiusBase * factor;
  const clampedBase = Math.min(Math.max(scaledBase, radiusMin), radiusMax);
  const ratio = clampedBase / radiusBase;
  variation.radius["scale-px"].$value.forEach((stepPx, index) => {
    const exempt = radiusClamp.exemptSteps.includes(stepPx);
    const value = exempt ? stepPx : Math.round(stepPx * ratio);
    addRole(`radius-${RADIUS_NAMES[index]}`, px(value), "default", "variation");
  });

  // Motion: one multiplier on every duration; instant stays 0; easing
  // curves untouched (6.1). reduce-motion-always caps per IC-4.
  const motionFactor = schema["motion-scale-factors"][axes["motion-scale"]];
  const reduceMotion = flagSet.has("reduce-motion-always");
  for (const step of MOTION_STEPS) {
    const base = variation.motion["durations-ms"].$value[step];
    let scaled = step === "instant" ? 0 : Math.round(base * motionFactor);
    if (reduceMotion && scaled > 100) scaled = 100;
    addRole(`motion-${step}`, `${fmt(scaled)}ms`, "default", "variation");
  }
  addRole("ease-primary", variation.motion.easing.$value.primary, "default", "variation");
  if (variation.motion.easing.$value.entry) {
    addRole("ease-entry", variation.motion.easing.$value.entry, "default", "variation");
  }
  const transformsBase = variation.motion.transforms?.$value ?? "allowed";
  addRole(
    "motion-transforms",
    reduceMotion ? "none" : transformsBase,
    "default",
    "variation",
  );

  // Accent slots (4.1): hue rotates with the accent axis.
  for (const [slot, entry] of Object.entries(core.accent)) {
    if (!entry.$value) continue;
    const value = entry.$value;
    const slotUsesHue = value.hue === "accent";
    const light = { L: value.light.L, C: value.light.C, H: slotUsesHue ? hueDeg : 0 };
    const dark = { L: value.dark.L, C: value.dark.C, H: slotUsesHue ? hueDeg : 0 };
    const { css, overlaid } = colorValue(slot, light, dark);
    const projectWon = overlaid || (customHue && slotUsesHue);
    addRole(slot, css, projectWon ? "project" : "default", projectWon ? "profile" : "core");
  }

  // Focus recipe (IC-2 pinned double ring).
  const focusLayers = core["focus-recipe"].$value.layers
    .map((layer) => `0 0 0 ${fmt(layer.spreadPx)}px var(--dos-${layer.colorRole})`)
    .join(", ");
  addRole("focus-ring-shadow", focusLayers, "default", "core");

  // Status slots (4.1): fixed triad hues with per-hue warning pairing.
  const statusSlots = core.status.slots;
  for (const [status, center] of Object.entries(core.status.centers.$value)) {
    const pick = (slotValue) => {
      if (slotValue.default) {
        return status === "warning" ? slotValue.warning : slotValue.default;
      }
      return slotValue;
    };
    const emitStatus = (shortName, slotName) => {
      const slotValue = statusSlots[slotName].$value;
      const picked = pick(slotValue);
      const usesHue = slotValue.hue === "status";
      const light = { L: picked.light.L, C: picked.light.C, H: usesHue ? center : 0 };
      const dark = { L: picked.dark.L, C: picked.dark.C, H: usesHue ? center : 0 };
      const roleName = `status-${status}-${shortName}`;
      const { css, overlaid } = colorValue(roleName, light, dark);
      addRole(roleName, css, overlaid ? "project" : "default", overlaid ? "profile" : "core");
    };
    emitStatus("text", "status-text");
    emitStatus("solid", "status-solid");
    emitStatus("on", "on-status");
    emitStatus("subtle-bg", "status-subtle-bg");
    emitStatus("border", "status-border");
  }

  // Neutrals (5.8): L pinned per mode; chroma from the tint axis; hue from
  // the accent when tinted.
  const highContrastBorders = flagSet.has("high-contrast-borders");
  const emitNeutral = (name, entry, group) => {
    const light = { L: entry.light.L, C: tintChroma, H: neutralHue };
    const dark = { L: entry.dark.L, C: tintChroma, H: neutralHue };
    const { css, overlaid } = colorValue(name, light, dark);
    const projectWon = overlaid || (customHue && neutralsUseHue);
    addRole(name, css, projectWon ? "project" : "default", projectWon ? "profile" : "variation");
  };
  for (const [name, entry] of Object.entries(fills)) emitNeutral(name, entry, "fills");
  for (const [name, entry] of Object.entries(texts)) emitNeutral(name, entry, "texts");
  const hairlineEntry = highContrastBorders ? borders["border-strong"] : borders["border-hairline"];
  emitNeutral("border-hairline", hairlineEntry, "borders");
  emitNeutral("border-strong", borders["border-strong"], "borders");

  // Elevation (5.8): level-to-fill mapping, shadow recipes, scrim.
  const levels = variation.elevation.levels.$value;
  for (const level of ["0", "1", "2", "3", "4"]) {
    addRole(`elevation-fill-${level}`, `var(--dos-${levels[level].fill})`, "default", "variation");
  }
  for (const level of ["1", "2", "3", "4"]) {
    const shadow = levels[level].shadow;
    const parts = [];
    if (shadow.ringRole) parts.push(`0 0 0 1px var(--dos-${shadow.ringRole})`);
    for (const layer of shadow.layers ?? []) {
      parts.push(
        `${len(layer.x)} ${len(layer.y)} ${len(layer.blur)} ${len(layer.spread)} ${alphaPair(layer.alphaLight, layer.alphaDark)}`,
      );
    }
    addRole(`shadow-level-${level}`, parts.length > 0 ? parts.join(", ") : "none", "default", "variation");
  }
  const scrim = variation.elevation.scrim.$value;
  addRole("scrim", alphaPair(scrim.alphaLight, scrim.alphaDark), "default", "variation");

  // Surface treatment: translucency parameters with the reduce-transparency
  // escape flag forcing opaque (6.2, CS-6 posture).
  const surface = variation.surface.$value;
  const translucent =
    surface.treatment === "translucent-capable" && !flagSet.has("reduce-transparency");
  addRole(
    "panel-backdrop-filter",
    translucent ? `blur(${fmt(surface.blurPx)}px) saturate(${fmt(surface.saturate)})` : "none",
    "default",
    "variation",
  );
  addRole("panel-opacity", translucent ? fmt(surface.panelOpacity) : "1", "default", "variation");

  // --- emission -----------------------------------------------------------

  const colorScheme =
    axes.mode === "system" ? "light dark" : axes.mode === "light" ? "light" : "dark";
  const lines = [];
  lines.push("/* Generated by dev-os-design-resolve. Do not hand-edit: values");
  lines.push("   resolve from the committed design profile and the shipped token");
  lines.push("   assets. The resolution receipt beside this file names the winning");
  lines.push("   layer and source digest per role. */");
  lines.push(":root {");
  lines.push(`  color-scheme: ${colorScheme};`);
  for (const [name, entry] of roles) {
    lines.push(`  --dos-${name}: ${entry.value};`);
  }
  lines.push("}");
  const css = `${lines.join("\n")}\n`;

  const sourceDigests = {
    core: coreRead.digest,
    variation: variationRead.digest,
    profile: profileRead.digest,
  };
  const sortedRoleNames = [...roles.keys()].sort();
  const receiptRoles = {};
  for (const name of sortedRoleNames) {
    const entry = roles.get(name);
    receiptRoles[name] = {
      winningLayer: entry.winningLayer,
      sourceDigest: sourceDigests[entry.source],
    };
  }
  const resolutionDigest = sha256(JSON.stringify({ css, roles: receiptRoles }));

  const receipt = {
    schema: "dev-os-design.resolution-receipt.v1",
    resolverVersion: RESOLVER_VERSION,
    variation: variationId,
    axes,
    flags,
    namespaces,
    spacingBaseUnitPx: u,
    roleCount: sortedRoleNames.length,
    roles: receiptRoles,
    sources: {
      "core.tokens.json": sourceDigests.core,
      [`${variationId}.tokens.json`]: sourceDigests.variation,
      profile: sourceDigests.profile,
    },
    outputs: { sheet: SHEET_NAME },
    resolutionDigest,
  };

  return { css, receipt };
}

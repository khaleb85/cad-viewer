import {
  AcDbAngleUnits,
  type AcDbDatabase,
  type AcDbFormatterOptions,
  AcDbLinearUnits
} from '@mlightcad/data-model'

/** Linear/angular unit settings used when formatting measurement labels. */
export interface AcApMeasurementUnits {
  /** Linear display format (LUNITS). */
  lunits: number
  /** Linear display precision (LUPREC). */
  luprec: number
  /** Angular display format (AUNITS). */
  aunits: number
  /** Angular display precision (AUPREC). */
  auprec: number
  /** Length display unit (INSUNITS code) or {@link MEASUREMENT_LENGTH_UNIT_FOLLOW_DRAWING}. */
  lengthUnit: number
}

/** Sentinel length unit meaning "follow the drawing units" (no conversion). */
export const MEASUREMENT_LENGTH_UNIT_FOLLOW_DRAWING = -1

/** AutoCAD INSUNITS code → scale factor expressed in millimeters. */
const ACAD_UNIT_TO_MM: Readonly<Record<number, number>> = {
  0: 1,
  1: 25.4,
  2: 304.8,
  3: 1609344,
  4: 1,
  5: 10,
  6: 1000,
  7: 1000000,
  8: 0.0000254,
  9: 0.0254,
  10: 914.4,
  11: 0.0000001,
  12: 0.000001,
  13: 0.001,
  14: 100,
  15: 10000,
  16: 100000,
  17: 1000000000000,
  18: 149597870700000,
  19: 9.4607304725808e18,
  20: 3.085677581491367e19,
  21: 304.80060960121926,
  22: 25.400050800101603,
  23: 914.4018288036576,
  24: 1609347.2186944375
}

/** Short Latin suffixes shown after converted measurement lengths. */
const ACAD_UNIT_SYMBOLS: Readonly<Record<number, string>> = {
  1: 'in',
  2: 'ft',
  4: 'mm',
  5: 'cm',
  6: 'm',
  7: 'km',
  10: 'yd'
}

function acapUnitToMm(unit: number): number {
  if (!Number.isFinite(unit)) return 1
  return ACAD_UNIT_TO_MM[Math.trunc(unit)] ?? 1
}

/** Scale a value expressed in `fromUnit` so it is expressed in `toUnit`. */
export function convertLengthValue(
  value: number,
  fromUnit: number,
  toUnit: number
): number {
  const toMm = acapUnitToMm(toUnit)
  if (toMm === 0) return value
  return value * (acapUnitToMm(fromUnit) / toMm)
}

/** Scale an area expressed in `fromUnit` so it is expressed in `toUnit`. */
export function convertAreaValue(
  value: number,
  fromUnit: number,
  toUnit: number
): number {
  const factor = convertLengthValue(1, fromUnit, toUnit)
  return value * factor * factor
}

/** Short symbol for a length-unit code, or empty when unknown / follow-drawing. */
export function measurementLengthUnitSymbol(unit: number): string {
  return ACAD_UNIT_SYMBOLS[Math.trunc(unit)] ?? ''
}

/** Numeric value stored on a committed measurement so its badge can be reformatted. */
export type AcApMeasurementValue =
  | { kind: 'length'; value: number }
  | { kind: 'area'; value: number }
  | { kind: 'angle'; radians: number }
  | { kind: 'coordinate'; x: number; y: number }

/** Display flags for length / area / coordinate measurement labels. */
export const MEASUREMENT_LENGTH_FORMAT_OPTIONS: AcDbFormatterOptions = {
  showUnits: true,
  showApproximate: true
}

/**
 * Display flags for a length already rescaled to another physical unit. The
 * formatter must not add the drawing suffix — the target unit symbol is
 * appended by the caller.
 */
const MEASUREMENT_CONVERTED_LENGTH_FORMAT_OPTIONS: AcDbFormatterOptions = {
  showUnits: false,
  showApproximate: true
}

/** Display flags for included-angle measurement labels. */
export const MEASUREMENT_ANGLE_FORMAT_OPTIONS: AcDbFormatterOptions = {
  showUnits: true,
  showApproximate: true,
  applyAngbaseAngdir: false
}

/**
 * Session overrides for measurement display units. `undefined` fields follow
 * the current drawing (LUNITS / LUPREC / AUNITS / AUPREC).
 */
let measurementUnitOverride: Partial<AcApMeasurementUnits> = {}

/** Header fields the formatter reads on each `formatLength` / `formatAngle` call. */
interface AcDbUnitHeader {
  _lunits: number
  _luprec: number
  _aunits: number
  _auprec: number
}

function asUnitHeader(db: AcDbDatabase): AcDbUnitHeader {
  return db as unknown as AcDbUnitHeader
}

/**
 * Effective measurement units: session override when the user changed a ribbon
 * control, otherwise the current drawing units.
 */
export function getEffectiveMeasurementUnits(
  db: AcDbDatabase
): AcApMeasurementUnits {
  return {
    lunits: measurementUnitOverride.lunits ?? db.lunits,
    luprec: measurementUnitOverride.luprec ?? db.luprec,
    aunits: measurementUnitOverride.aunits ?? db.aunits,
    auprec: measurementUnitOverride.auprec ?? db.auprec,
    lengthUnit:
      measurementUnitOverride.lengthUnit ??
      MEASUREMENT_LENGTH_UNIT_FOLLOW_DRAWING
  }
}

/** Fields the user has overridden on the Measurement ribbon unit panels. */
export function getMeasurementUnitOverride(): Partial<AcApMeasurementUnits> {
  return { ...measurementUnitOverride }
}

/**
 * Record a user override for one or more measurement unit fields.
 * Does not change drawing system variables.
 */
export function setMeasurementUnitOverride(
  patch: Partial<AcApMeasurementUnits>
): void {
  if (patch.lunits != null) measurementUnitOverride.lunits = patch.lunits
  if (patch.luprec != null) measurementUnitOverride.luprec = patch.luprec
  if (patch.aunits != null) measurementUnitOverride.aunits = patch.aunits
  if (patch.auprec != null) measurementUnitOverride.auprec = patch.auprec
  if (patch.lengthUnit != null)
    measurementUnitOverride.lengthUnit = patch.lengthUnit
}

/** Clear session measurement unit overrides (document open / tests). */
export function resetMeasurementUnitOverride(): void {
  measurementUnitOverride = {}
}

/**
 * User calibration of the drawing scale: one drawing unit measures `factor`
 * real `unit`s. Used for drawings without INSUNITS or drawn out of scale.
 */
export interface AcApMeasurementCalibration {
  /** Real length of one drawing unit, expressed in {@link unit}. */
  factor: number
  /** INSUNITS code of the real unit the calibration was entered in. */
  unit: number
}

/** Calibrations keyed by layout BTR id ('' when no layout is known). */
const measurementCalibrations = new Map<string, AcApMeasurementCalibration>()
let activeCalibrationLayoutId = ''
const calibrationListeners = new Set<() => void>()

function calibrationKey(layoutId?: string): string {
  return layoutId ?? activeCalibrationLayoutId
}

function notifyCalibrationChanged(): void {
  for (const listener of calibrationListeners) listener()
}

/**
 * Factor that maps a measured drawing length onto a known real length, or
 * `undefined` when either length is not a positive finite number.
 */
export function measurementCalibrationFactor(
  measured: number,
  real: number
): number | undefined {
  if (!(measured > 0) || !(real > 0)) return undefined
  const factor = real / measured
  return Number.isFinite(factor) ? factor : undefined
}

/**
 * Set the layout whose calibration applies when a formatter call does not name
 * one. The view calls this whenever its active layout changes.
 */
export function setMeasurementCalibrationLayout(layoutId: string): void {
  activeCalibrationLayoutId = layoutId
}

/** Calibration of `layoutId` (default: active layout), if any. */
export function getMeasurementCalibration(
  layoutId?: string
): AcApMeasurementCalibration | undefined {
  const calibration = measurementCalibrations.get(calibrationKey(layoutId))
  return calibration ? { ...calibration } : undefined
}

/**
 * Calibrate `layoutId` (default: active layout). Lengths are multiplied by
 * `factor`, areas by its square; angles and coordinates are not affected.
 * Ignored when the factor is not a positive finite number.
 */
export function setMeasurementCalibration(
  calibration: AcApMeasurementCalibration,
  layoutId?: string
): boolean {
  const { factor, unit } = calibration
  if (!(factor > 0) || !Number.isFinite(factor)) return false
  measurementCalibrations.set(calibrationKey(layoutId), { factor, unit })
  notifyCalibrationChanged()
  return true
}

/** Back to the drawing scale on `layoutId` (default: active layout). */
export function clearMeasurementCalibration(layoutId?: string): void {
  if (measurementCalibrations.delete(calibrationKey(layoutId))) {
    notifyCalibrationChanged()
  }
}

/** Drop every calibration (document open / tests). */
export function resetMeasurementCalibration(): void {
  const hadCalibration = measurementCalibrations.size > 0
  measurementCalibrations.clear()
  if (hadCalibration) notifyCalibrationChanged()
}

/** Notify when a calibration is set or cleared. Returns the unsubscribe. */
export function subscribeMeasurementCalibration(
  listener: () => void
): () => void {
  calibrationListeners.add(listener)
  return () => {
    calibrationListeners.delete(listener)
  }
}

/**
 * True when a ribbon override differs from the drawing header. Formatting then
 * patches private header fields for the duration of one formatter call and
 * restores them — it never writes LUNITS / LUPREC / AUNITS / AUPREC sysvars.
 */
function hasEffectiveUnitOverride(db: AcDbDatabase): boolean {
  const units = getEffectiveMeasurementUnits(db)
  return (
    units.lunits !== db.lunits ||
    units.luprec !== db.luprec ||
    units.aunits !== db.aunits ||
    units.auprec !== db.auprec
  )
}

/** LUNITS values that assume drawing INSUNITS, not arbitrary physical units. */
function isDrawingNativeLengthFormat(lunits: number): boolean {
  return (
    lunits === AcDbLinearUnits.Architectural ||
    lunits === AcDbLinearUnits.Engineering
  )
}

/**
 * Run `fn` with the formatter reading effective measurement units.
 * Drawing system variables are not changed.
 */
function withMeasurementFormatContext<T>(
  db: AcDbDatabase,
  fn: () => T,
  formatPatch?: { forceDecimalLength?: boolean }
): T {
  const units = getEffectiveMeasurementUnits(db)
  const lunitsForFormat =
    formatPatch?.forceDecimalLength && isDrawingNativeLengthFormat(units.lunits)
      ? AcDbLinearUnits.Decimal
      : units.lunits
  const needsPatch =
    hasEffectiveUnitOverride(db) || lunitsForFormat !== units.lunits

  if (!needsPatch) return fn()

  const header = asUnitHeader(db)
  const prev = {
    lunits: header._lunits,
    luprec: header._luprec,
    aunits: header._aunits,
    auprec: header._auprec
  }
  header._lunits = lunitsForFormat
  header._luprec = units.luprec
  header._aunits = units.aunits
  header._auprec = units.auprec
  try {
    return fn()
  } finally {
    header._lunits = prev.lunits
    header._luprec = prev.luprec
    header._aunits = prev.aunits
    header._auprec = prev.auprec
  }
}

/**
 * Pads the first decimal number of `text` to `precision` places. The
 * formatter strips trailing zeros (`2.400` → `2.4`); a precision the user
 * picked explicitly should show them, as other CAD viewers do.
 */
function padDecimalZeros(text: string, precision: number): string {
  if (precision <= 0) return text
  return text.replace(/(\d+)(?:([.,])(\d*))?/, (_match, int, sep, frac) => {
    const digits = (frac ?? '').padEnd(precision, '0')
    return `${int}${sep ?? '.'}${digits}`
  })
}

/** Format a linear value without applying a physical-unit conversion. */
function formatMeasurementLengthRaw(
  db: AcDbDatabase,
  value: number,
  options: AcDbFormatterOptions = MEASUREMENT_LENGTH_FORMAT_OPTIONS,
  formatPatch?: { forceDecimalLength?: boolean }
): string {
  const text = withMeasurementFormatContext(
    db,
    () => db.formatter.formatLength(value, options),
    formatPatch
  )
  const precision = measurementUnitOverride.luprec
  if (precision == null) return text
  const units = getEffectiveMeasurementUnits(db)
  const isDecimal =
    units.lunits === AcDbLinearUnits.Decimal ||
    (formatPatch?.forceDecimalLength &&
      isDrawingNativeLengthFormat(units.lunits))
  return isDecimal ? padDecimalZeros(text, precision) : text
}

/** Merge caller flags with converted-length defaults (units suffix always off). */
function convertedLengthFormatOptions(
  options: AcDbFormatterOptions
): AcDbFormatterOptions {
  return {
    ...MEASUREMENT_CONVERTED_LENGTH_FORMAT_OPTIONS,
    ...options,
    showUnits: false
  }
}

/**
 * Length unit code to convert measurement values to, or `undefined` when labels
 * should stay in drawing units (no override selected, the override equals the
 * drawing's INSUNITS, INSUNITS is undefined, or the follow-drawing sentinel is
 * active).
 */
function convertedLengthUnit(db: AcDbDatabase): number | undefined {
  const fromUnit = db.insunits ?? 0
  if (fromUnit === 0) return undefined

  const target = measurementUnitOverride.lengthUnit
  if (
    target == null ||
    target === fromUnit ||
    target === MEASUREMENT_LENGTH_UNIT_FOLLOW_DRAWING
  )
    return undefined
  return target
}

/**
 * Calibrated display unit: the selected length unit, or the calibration unit
 * when the user follows the drawing.
 */
function calibratedLengthUnit(calibration: AcApMeasurementCalibration): number {
  const target = measurementUnitOverride.lengthUnit
  return target == null || target === MEASUREMENT_LENGTH_UNIT_FOLLOW_DRAWING
    ? calibration.unit
    : target
}

/** Format an already converted value and append `symbol` (with `power`). */
function formatConvertedLength(
  db: AcDbDatabase,
  value: number,
  options: AcDbFormatterOptions,
  unit: number,
  power: '' | '²'
): string {
  const text = formatMeasurementLengthRaw(
    db,
    value,
    convertedLengthFormatOptions(options),
    { forceDecimalLength: true }
  )
  const symbol = measurementLengthUnitSymbol(unit)
  return symbol ? `${text} ${symbol}${power}` : `${text}${power}`
}

/**
 * Length label in effective units, without applying any calibration. For
 * values read from entities (properties): calibration corrects what is
 * picked on screen, e.g. paper space over a scaled viewport, not entity data.
 */
export function formatUncalibratedLength(
  db: AcDbDatabase,
  value: number,
  options: AcDbFormatterOptions = MEASUREMENT_LENGTH_FORMAT_OPTIONS
): string {
  const target = convertedLengthUnit(db)
  if (target == null) return formatMeasurementLengthRaw(db, value, options)
  const scaled = convertLengthValue(value, db.insunits ?? 0, target)
  return formatConvertedLength(db, scaled, options, target, '')
}

/**
 * Format a linear distance using effective measurement units and the
 * calibration of `layoutId` (default: active layout).
 */
export function formatMeasurementLength(
  db: AcDbDatabase,
  value: number,
  options: AcDbFormatterOptions = MEASUREMENT_LENGTH_FORMAT_OPTIONS,
  layoutId?: string
): string {
  const calibration = getMeasurementCalibration(layoutId)
  if (!calibration) return formatUncalibratedLength(db, value, options)

  const target = calibratedLengthUnit(calibration)
  const scaled = convertLengthValue(
    value * calibration.factor,
    calibration.unit,
    target
  )
  return formatConvertedLength(db, scaled, options, target, '')
}

/**
 * Format an area using effective measurement units (length unit squared) and
 * the calibration of `layoutId` (default: active layout).
 */
export function formatMeasurementArea(
  db: AcDbDatabase,
  value: number,
  options: AcDbFormatterOptions = MEASUREMENT_LENGTH_FORMAT_OPTIONS,
  layoutId?: string
): string {
  const calibration = getMeasurementCalibration(layoutId)
  if (calibration) {
    const target = calibratedLengthUnit(calibration)
    const scaled = convertAreaValue(
      value * calibration.factor * calibration.factor,
      calibration.unit,
      target
    )
    return formatConvertedLength(db, scaled, options, target, '²')
  }

  return formatUncalibratedArea(db, value, options)
}

/** Area counterpart of {@link formatUncalibratedLength}. */
export function formatUncalibratedArea(
  db: AcDbDatabase,
  value: number,
  options: AcDbFormatterOptions = MEASUREMENT_LENGTH_FORMAT_OPTIONS
): string {
  const target = convertedLengthUnit(db)
  if (target == null) {
    return `${formatMeasurementLengthRaw(db, value, options)}²`
  }
  const scaled = convertAreaValue(value, db.insunits ?? 0, target)
  return formatConvertedLength(db, scaled, options, target, '²')
}

/**
 * Rounds `value` to `precision` decimal places.
 *
 * Used to work around {@link AcDbFormatter} `formatDecimal`: for non-integers it
 * runs `toFixed(precision)` then strips with `/\.?0+$/`, which turns `"90"` into
 * `"9"` (and `"100"` into `"1"`). Pre-rounding lets whole numbers hit the
 * `Number.isInteger` fast path that returns the full digit string.
 */
function quantizeDecimal(value: number, precision: number): number {
  if (!Number.isFinite(value)) return value
  const p = Math.max(0, Math.floor(precision))
  const factor = 10 ** p
  const quantized = Math.round(value * factor) / factor
  return Object.is(quantized, -0) ? 0 : quantized
}

/**
 * Pre-round an included angle so {@link AcDbFormatter.formatAngle} cannot drop
 * trailing zeros from the decimal-degree (or similar) display string.
 */
function radiansForMeasurementFormat(
  radians: number,
  aunits: number,
  auprec: number
): number {
  switch (aunits) {
    case AcDbAngleUnits.DecimalDegrees: {
      const deg = quantizeDecimal((radians * 180) / Math.PI, auprec)
      return (deg * Math.PI) / 180
    }
    case AcDbAngleUnits.Gradians: {
      // π rad = 200 gon
      const grads = quantizeDecimal(radians * (200 / Math.PI), auprec)
      return grads * (Math.PI / 200)
    }
    case AcDbAngleUnits.Radians:
      return quantizeDecimal(radians, auprec)
    default:
      return radians
  }
}

/** Format an angle in radians using effective measurement units. */
export function formatMeasurementAngle(
  db: AcDbDatabase,
  radians: number,
  options: AcDbFormatterOptions = MEASUREMENT_ANGLE_FORMAT_OPTIONS
): string {
  return withMeasurementFormatContext(db, () => {
    const { aunits, auprec } = getEffectiveMeasurementUnits(db)
    const value = radiansForMeasurementFormat(radians, aunits, auprec)
    return db.formatter.formatAngle(value, {
      ...MEASUREMENT_ANGLE_FORMAT_OPTIONS,
      ...options,
      applyAngbaseAngdir: false
    })
  })
}

/**
 * Format a stored measurement value for a badge label, calibrated for
 * `layoutId` (default: active layout). Coordinates are positions in the
 * drawing and are never calibrated.
 */
export function formatMeasurementValue(
  db: AcDbDatabase,
  value: AcApMeasurementValue,
  layoutId?: string
): string {
  const options = MEASUREMENT_LENGTH_FORMAT_OPTIONS
  switch (value.kind) {
    case 'length':
      return formatMeasurementLength(db, value.value, options, layoutId)
    case 'area':
      return formatMeasurementArea(db, value.value, options, layoutId)
    case 'angle':
      return formatMeasurementAngle(db, value.radians)
    case 'coordinate': {
      const x = formatUncalibratedLength(db, value.x, options)
      const y = formatUncalibratedLength(db, value.y, options)
      return `X ${x}  Y ${y}`
    }
  }
}

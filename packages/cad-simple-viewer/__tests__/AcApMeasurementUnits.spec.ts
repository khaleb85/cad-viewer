import type { AcDbDatabase } from '@mlightcad/data-model'
import { AcDbLinearUnits } from '@mlightcad/data-model'

import {
  clearMeasurementCalibration,
  formatMeasurementAngle,
  formatMeasurementArea,
  formatMeasurementLength,
  formatMeasurementValue,
  getEffectiveMeasurementUnits,
  getMeasurementCalibration,
  getMeasurementUnitOverride,
  MEASUREMENT_LENGTH_UNIT_FOLLOW_DRAWING,
  measurementCalibrationFactor,
  resetMeasurementCalibration,
  resetMeasurementUnitOverride,
  setMeasurementCalibration,
  setMeasurementCalibrationLayout,
  setMeasurementUnitOverride,
  subscribeMeasurementCalibration
} from '../src/util/AcApMeasurementUnits'

function mockDb(options?: {
  insunits?: number
  lunits?: number
}): AcDbDatabase {
  const db = {
    _lunits: options?.lunits ?? 2,
    _luprec: 4,
    _aunits: 0,
    _auprec: 0,
    insunits: options?.insunits ?? 4,
    get lunits() {
      return this._lunits
    },
    get luprec() {
      return this._luprec
    },
    get aunits() {
      return this._aunits
    },
    get auprec() {
      return this._auprec
    },
    formatter: {
      formatLength(value: number, options?: { showUnits?: boolean }) {
        const suffix =
          options?.showUnits === false
            ? ''
            : db.insunits === 4
              ? ' mm'
              : ''
        return `L${Number(value).toFixed(db._luprec)}:${db._lunits}${suffix}`
      },
      formatAngle(radians: number) {
        return `A${radians}:${db._aunits}:${db._auprec}`
      }
    }
  }
  return db as unknown as AcDbDatabase
}

describe('AcApMeasurementUnits', () => {
  afterEach(() => {
    resetMeasurementUnitOverride()
  })

  it('follows drawing units until the user overrides a field', () => {
    const db = mockDb()
    expect(getEffectiveMeasurementUnits(db)).toEqual({
      lunits: 2,
      luprec: 4,
      aunits: 0,
      auprec: 0,
      lengthUnit: MEASUREMENT_LENGTH_UNIT_FOLLOW_DRAWING
    })

    setMeasurementUnitOverride({ luprec: 2, aunits: 3 })
    expect(getEffectiveMeasurementUnits(db)).toEqual({
      lunits: 2,
      luprec: 2,
      aunits: 3,
      auprec: 0,
      lengthUnit: MEASUREMENT_LENGTH_UNIT_FOLLOW_DRAWING
    })
    expect(getMeasurementUnitOverride()).toEqual({ luprec: 2, aunits: 3 })
  })

  it('formats length with the override without changing drawing units', () => {
    const db = mockDb()
    setMeasurementUnitOverride({ lunits: 1, luprec: 1 })

    expect(formatMeasurementLength(db, 12.3456)).toBe('L12.3:1 mm')
    expect(db.lunits).toBe(2)
    expect(db.luprec).toBe(4)
  })

  it('formats angle, area, and coordinate labels from stored values', () => {
    const db = mockDb()
    setMeasurementUnitOverride({ aunits: 1, auprec: 2, luprec: 1 })

    expect(formatMeasurementAngle(db, 1.5)).toBe('A1.5:1:2')
    expect(formatMeasurementValue(db, { kind: 'area', value: 10 })).toBe(
      'L10.0:2 mm²'
    )
    expect(
      formatMeasurementValue(db, { kind: 'coordinate', x: 1, y: 2 })
    ).toBe('X L1.0:2 mm  Y L2.0:2 mm')
  })

  it('keeps trailing zeros on near-right angles (formatter toFixed strip bug)', () => {
    // AcDbFormatter.formatDecimal turns toFixed(0) of 90.16 ("90") into "9"
    // via /\.?0+$/. Measurement formatting must pre-round so labels stay "90°".
    const { AcDbDatabase } = require('@mlightcad/data-model') as {
      AcDbDatabase: new () => AcDbDatabase
    }
    const db = new AcDbDatabase()
    const radians = (90.16096030272212 * Math.PI) / 180
    expect(formatMeasurementAngle(db, radians)).toBe('90°')
    expect(formatMeasurementAngle(db, Math.PI / 2)).toBe('90°')
  })

  it('converts length to the selected unit and appends its symbol', () => {
    const db = mockDb() // insunits = 4 (millimeters)
    setMeasurementUnitOverride({ lengthUnit: 6 }) // meters

    expect(formatMeasurementLength(db, 1000)).toBe('L1.0000:2 m')
    expect(db.insunits).toBe(4)
  })

  it('follows drawing units for the follow-drawing sentinel', () => {
    const db = mockDb()
    setMeasurementUnitOverride({
      lengthUnit: MEASUREMENT_LENGTH_UNIT_FOLLOW_DRAWING
    })

    expect(formatMeasurementLength(db, 1000)).toBe('L1000.0000:2 mm')
  })

  it('converts area by the square of the selected length unit', () => {
    const db = mockDb() // insunits = 4 (millimeters)
    setMeasurementUnitOverride({ lengthUnit: 6 }) // meters

    expect(formatMeasurementArea(db, 3125000)).toBe('L3.1250:2 m²')
    expect(db.insunits).toBe(4)
  })

  it('keeps area in drawing units for the follow-drawing sentinel', () => {
    const db = mockDb()
    setMeasurementUnitOverride({
      lengthUnit: MEASUREMENT_LENGTH_UNIT_FOLLOW_DRAWING
    })

    expect(formatMeasurementArea(db, 3125000)).toBe('L3125000.0000:2 mm²')
  })

  it('skips conversion when drawing INSUNITS is undefined (0)', () => {
    const db = mockDb({ insunits: 0 })
    setMeasurementUnitOverride({ lengthUnit: 6 })

    expect(formatMeasurementLength(db, 1000)).toBe('L1000.0000:2')
    expect(formatMeasurementArea(db, 1000)).toBe('L1000.0000:2²')
  })

  it('uses decimal length format when converting with architectural LUNITS', () => {
    const db = mockDb({ lunits: AcDbLinearUnits.Architectural })
    setMeasurementUnitOverride({ lengthUnit: 6 })

    expect(formatMeasurementLength(db, 1000)).toBe('L1.0000:2 m')
  })

  it('converts from feet drawing units to millimeters', () => {
    const db = mockDb({ insunits: 2 })
    setMeasurementUnitOverride({ lengthUnit: 4 })

    expect(formatMeasurementLength(db, 1)).toBe('L304.8000:2 mm')
  })

  it('restores follow-drawing length unit after reset', () => {
    const db = mockDb()
    setMeasurementUnitOverride({ lengthUnit: 6 })
    resetMeasurementUnitOverride()

    expect(getEffectiveMeasurementUnits(db).lengthUnit).toBe(
      MEASUREMENT_LENGTH_UNIT_FOLLOW_DRAWING
    )
    expect(formatMeasurementLength(db, 1000)).toBe('L1000.0000:2 mm')
  })
})

describe('AcApMeasurementUnits calibration', () => {
  beforeEach(() => {
    setMeasurementCalibrationLayout('model')
  })

  afterEach(() => {
    resetMeasurementUnitOverride()
    resetMeasurementCalibration()
  })

  it('computes the factor from a measured and a real length', () => {
    expect(measurementCalibrationFactor(250, 5)).toBe(0.02)
    expect(measurementCalibrationFactor(0, 5)).toBeUndefined()
    expect(measurementCalibrationFactor(250, 0)).toBeUndefined()
    expect(measurementCalibrationFactor(250, -1)).toBeUndefined()
  })

  it('scales lengths by the factor and labels them in the calibration unit', () => {
    const db = mockDb({ insunits: 0 })
    setMeasurementCalibration({ factor: 0.02, unit: 6 })

    expect(formatMeasurementLength(db, 250)).toBe('L5.0000:2 m')
  })

  it('scales areas by the square of the factor', () => {
    const db = mockDb({ insunits: 0 })
    setMeasurementCalibration({ factor: 2, unit: 6 })

    expect(formatMeasurementArea(db, 3)).toBe('L12.0000:2 m²')
  })

  it('leaves angles and coordinates uncalibrated', () => {
    const db = mockDb()
    const angle = formatMeasurementAngle(db, 1)
    setMeasurementCalibration({ factor: 2, unit: 6 })

    expect(formatMeasurementAngle(db, 1)).toBe(angle)
    expect(
      formatMeasurementValue(db, { kind: 'coordinate', x: 10, y: 20 })
    ).toBe('X L10.0000:2 mm  Y L20.0000:2 mm')
    expect(formatMeasurementValue(db, { kind: 'length', value: 10 })).toBe(
      'L20.0000:2 m'
    )
  })

  it('converts calibrated values to the selected length unit', () => {
    const db = mockDb({ insunits: 0 })
    setMeasurementCalibration({ factor: 0.02, unit: 6 })
    setMeasurementUnitOverride({ lengthUnit: 5 })

    expect(formatMeasurementLength(db, 250)).toBe('L500.0000:2 cm')
    expect(formatMeasurementArea(db, 2500)).toBe('L10000.0000:2 cm²')
  })

  it('keeps one calibration per layout', () => {
    const db = mockDb()
    setMeasurementCalibration({ factor: 2, unit: 6 }, 'sheet')

    expect(formatMeasurementLength(db, 10)).toBe('L10.0000:2 mm')
    expect(formatMeasurementLength(db, 10, undefined, 'sheet')).toBe(
      'L20.0000:2 m'
    )
    setMeasurementCalibrationLayout('sheet')
    expect(formatMeasurementLength(db, 10)).toBe('L20.0000:2 m')
  })

  it('returns to the drawing scale when cleared', () => {
    const db = mockDb()
    const listener = jest.fn()
    const unsubscribe = subscribeMeasurementCalibration(listener)
    setMeasurementCalibration({ factor: 2, unit: 6 })
    clearMeasurementCalibration()
    unsubscribe()

    expect(listener).toHaveBeenCalledTimes(2)
    expect(getMeasurementCalibration()).toBeUndefined()
    expect(formatMeasurementLength(db, 10)).toBe('L10.0000:2 mm')
  })

  it('rejects a factor that is not positive', () => {
    expect(setMeasurementCalibration({ factor: 0, unit: 6 })).toBe(false)
    expect(setMeasurementCalibration({ factor: NaN, unit: 6 })).toBe(false)
    expect(getMeasurementCalibration()).toBeUndefined()
  })
})

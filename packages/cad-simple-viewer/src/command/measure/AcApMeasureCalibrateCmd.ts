import {
  type AcDbDatabase,
  AcGePoint3d,
  type AcGePoint3dLike
} from '@mlightcad/data-model'
import { acTrHtmlCssColor, AcTrHtmlElement } from '@mlightcad/three-renderer'

import type { AcApContext } from '../../app/index.js'
import {
  AcEdPromptDoubleOptions,
  AcEdPromptKeywordOptions,
  AcEdPromptPointOptions,
  AcEdPromptStatus
} from '../../editor/index.js'
import { AcApI18n } from '../../i18n/index.js'
import {
  acapGetMeasurementColor,
  clearMeasurementCalibration,
  formatMeasurementLength,
  getMeasurementCalibration,
  measurementCalibrationFactor,
  setMeasurementCalibration
} from '../../util/index.js'
import type { AcTrView2d } from '../../view/index.js'
import { AcApMeasureDistanceJig } from './AcApMeasureDistanceCmd.js'
import { AcApMeasureDrawCmd } from './AcApMeasureDrawCmd.js'
import {
  MEASUREMENT_LIVE_LAYER,
  refreshMeasurementValueLabels
} from './AcApMeasurementStore.js'

/** Two picked points and their distance in drawing units. */
export interface AcApMeasureSegment {
  /** First picked point in world coordinates. */
  start: AcGePoint3dLike
  /** Second picked point in world coordinates. */
  end: AcGePoint3dLike
  /** Distance between the points in drawing units. */
  distance: number
}

/** Real units offered by the calibration prompt, as INSUNITS codes. */
const CALIBRATION_UNITS = [
  { key: 'millimeters', unit: 4 },
  { key: 'centimeters', unit: 5 },
  { key: 'meters', unit: 6 },
  { key: 'inches', unit: 1 },
  { key: 'feet', unit: 2 }
] as const

/** Default real unit: the current calibration's, else the drawing's, else meters. */
function defaultCalibrationUnit(
  context: AcApContext,
  layoutId: string
): number {
  const current = getMeasurementCalibration(layoutId)?.unit
  const drawing = context.doc.database.insunits ?? 0
  for (const candidate of [current, drawing]) {
    if (CALIBRATION_UNITS.some(({ unit }) => unit === candidate)) {
      return candidate as number
    }
  }
  return 6
}

/** Numbered marker drawn below a picked point. */
function createPointMarker(
  view: AcTrView2d,
  id: string,
  point: AcGePoint3dLike,
  text: string,
  color: string
): AcTrHtmlElement {
  // CSS2DRenderer resets the anchored element's `display` every frame, so the
  // flex centering lives on an inner element.
  const el = document.createElement('div')
  el.style.cssText =
    `width:24px;height:24px;border-radius:50%;border:1px solid ${color};` +
    'box-sizing:border-box;margin:0;padding:0;' +
    'background:var(--ml-ui-bg, rgba(255,255,255,0.95));' +
    'box-shadow:var(--ml-ui-shadow, 0 1px 4px rgba(0,0,0,0.2));' +
    'pointer-events:none;transform:translate(-50%,8px);'
  const label = document.createElement('div')
  label.textContent = text
  label.style.cssText =
    'display:flex;align-items:center;justify-content:center;' +
    `width:100%;height:100%;color:${color};font:500 12px/1 sans-serif;` +
    // Trims the font's descender room so the digit sits on the true center.
    'text-box:trim-both cap alphabetic;'
  el.appendChild(label)
  return new AcTrHtmlElement(el, {
    id,
    worldPosition: point,
    layer: MEASUREMENT_LIVE_LAYER,
    layoutId: view.activeLayoutBtrId
  })
}

/**
 * Keeps a picked segment on screen (line, length badge and the numbered
 * points) while the real length is asked, until {@link dispose}.
 */
export class AcApMeasureSegmentPreview {
  private readonly view: AcTrView2d
  private readonly jig: AcApMeasureDistanceJig
  private readonly markerIds: string[]

  constructor(view: AcTrView2d, db: AcDbDatabase, segment: AcApMeasureSegment) {
    this.view = view
    this.jig = new AcApMeasureDistanceJig(
      view,
      db,
      segment.start,
      acapGetMeasurementColor(db)
    )
    this.jig.update(segment.end)
    const color = acTrHtmlCssColor(acapGetMeasurementColor(db))
    const stamp = Date.now()
    this.markerIds = [segment.start, segment.end].map((point, index) => {
      const id = `measure-segment-point-${index}-${stamp}`
      view.htmlTransientManager.add(
        createPointMarker(view, id, point, String(index + 1), color)
      )
      return id
    })
    view.isHtmlDirty = true
  }

  dispose() {
    this.jig.end()
    for (const id of this.markerIds) this.view.htmlTransientManager.remove(id)
    this.view.isHtmlDirty = true
  }
}

/**
 * Prompts for two points with the distance measurement preview, without
 * committing a measurement.
 *
 * @param context - Current command context
 * @param firstPrompt - Prompt for the first point (may carry keywords)
 * @returns The segment (distance 0 when both points coincide), the keyword
 *   typed at the first prompt, or `undefined` when cancelled
 */
export async function acapPickMeasureSegment(
  context: AcApContext,
  firstPrompt = new AcEdPromptPointOptions(
    AcApI18n.t('jig.measureCalibrate.firstPoint')
  )
): Promise<AcApMeasureSegment | { keyword: string } | undefined> {
  const editor = context.view.editor
  const db = context.doc.database

  const first = await editor.getPoint(firstPrompt)
  if (first.status === AcEdPromptStatus.Keyword) {
    return { keyword: first.stringResult ?? '' }
  }
  if (first.status !== AcEdPromptStatus.OK || !first.value) return undefined
  const start = first.value

  const secondPrompt = new AcEdPromptPointOptions(
    AcApI18n.t('jig.measureCalibrate.secondPoint')
  )
  secondPrompt.useBasePoint = true
  secondPrompt.basePoint = new AcGePoint3d(start)
  secondPrompt.jig = new AcApMeasureDistanceJig(
    context.view,
    db,
    start,
    acapGetMeasurementColor(db)
  )
  const second = await editor.getPoint(secondPrompt)
  if (second.status !== AcEdPromptStatus.OK || !second.value) return undefined
  const end = second.value

  return { start, end, distance: Math.hypot(end.x - start.x, end.y - start.y) }
}

/**
 * `measurecalibrate`: sets the measurement scale of the active layout from a
 * known distance.
 *
 * The user picks two points (typically the ends of a dimension), types the
 * real length and its unit; from then on length and arc measurements are
 * multiplied by `real / measured` and areas by its square, including the
 * measurements already on screen. Angles and coordinates are not affected.
 * Drawing geometry and system variables are never changed. The `Original`
 * option at the first prompt returns to the drawing scale.
 */
export class AcApMeasureCalibrateCmd extends AcApMeasureDrawCmd {
  async execute(context: AcApContext) {
    const view = context.view as AcTrView2d
    const db = context.doc.database
    const layoutId = view.activeLayoutBtrId

    await this.withMeasureInput(context, async () => {
      const firstPrompt = new AcEdPromptPointOptions(
        AcApI18n.t('jig.measureCalibrate.firstPoint')
      )
      if (getMeasurementCalibration(layoutId)) {
        firstPrompt.keywords.add(
          AcApI18n.t('jig.measureCalibrate.keywords.original.display'),
          AcApI18n.t('jig.measureCalibrate.keywords.original.global'),
          AcApI18n.t('jig.measureCalibrate.keywords.original.local')
        )
      }
      const picked = await acapPickMeasureSegment(context, firstPrompt)
      if (!picked) return
      if ('keyword' in picked) {
        if (picked.keyword === 'Original') {
          clearMeasurementCalibration(layoutId)
          refreshMeasurementValueLabels(view, db)
          this.notify(AcApI18n.t('jig.measureCalibrate.cleared'))
        }
        return
      }

      if (!(picked.distance > 0)) {
        this.notify(AcApI18n.t('jig.measureCalibrate.samePoints'), 'warning')
        return
      }

      const preview = new AcApMeasureSegmentPreview(view, db, picked)
      try {
        await this.applyRealLength(context, view, layoutId, picked.distance)
      } finally {
        preview.dispose()
      }
    })
  }

  private async applyRealLength(
    context: AcApContext,
    view: AcTrView2d,
    layoutId: string,
    distance: number
  ) {
    const db = context.doc.database
    const measured = formatMeasurementLength(db, distance)
    const lengthPrompt = new AcEdPromptDoubleOptions(
      `${AcApI18n.t('jig.measureCalibrate.realLength')} (${measured})`
    )
    lengthPrompt.allowNegative = false
    lengthPrompt.allowZero = false
    const length = await context.view.editor.getDouble(lengthPrompt)
    if (length.status !== AcEdPromptStatus.OK || length.value == null) return

    const unitPrompt = new AcEdPromptKeywordOptions(
      AcApI18n.t('jig.measureCalibrate.unit')
    )
    const defaultUnit = defaultCalibrationUnit(context, layoutId)
    const unitByKeyword = new Map<string, number>()
    for (const { key, unit } of CALIBRATION_UNITS) {
      const keyword = unitPrompt.keywords.add(
        AcApI18n.t(`jig.measureCalibrate.keywords.${key}.display`),
        AcApI18n.t(`jig.measureCalibrate.keywords.${key}.global`),
        AcApI18n.t(`jig.measureCalibrate.keywords.${key}.local`)
      )
      unitByKeyword.set(keyword.globalName, unit)
      if (unit === defaultUnit) unitPrompt.keywords.default = keyword
    }
    unitPrompt.allowNone = true
    const unitResult = await context.view.editor.getKeywords(unitPrompt)
    let unit: number | undefined
    if (unitResult.status === AcEdPromptStatus.None) unit = defaultUnit
    else if (unitResult.status === AcEdPromptStatus.OK) {
      unit = unitByKeyword.get(unitResult.stringResult ?? '')
    }
    if (unit == null) return

    const factor = measurementCalibrationFactor(distance, length.value)
    if (factor == null) return
    setMeasurementCalibration({ factor, unit }, layoutId)
    refreshMeasurementValueLabels(view, db)
    this.notify(AcApI18n.t('jig.measureCalibrate.applied'))
  }
}

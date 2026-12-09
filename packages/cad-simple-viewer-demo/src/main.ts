import {
  type AcApContext,
  AcApDocManager,
  AcApMeasureDrawCmd,
  AcApMeasureSegmentPreview,
  AcApOpenDatabaseOptions,
  acapPickMeasureSegment,
  AcApSettingManager,
  AcEdOpenMode,
  AcEdSelectionEventArgs,
  type AcTrView2d,
  clearMeasurementCalibration,
  eventBus,
  formatMeasurementAngle,
  formatMeasurementLength,
  formatUncalibratedArea,
  formatUncalibratedLength,
  getMeasurementCalibration,
  getMeasurementUnitOverride,
  MEASUREMENT_LENGTH_UNIT_FOLLOW_DRAWING,
  refreshMeasurementValueLabels,
  resetMeasurementUnitOverride,
  setMeasurementCalibration,
  setMeasurementUnitOverride,
  subscribeMeasurementCalibration
} from '@mlightcad/cad-simple-viewer'
import {
  AcDbDatabase,
  acdbHostApplicationServices,
  AcDbObjectId,
  AcDbUnitsValue
} from '@mlightcad/data-model'

import { registerLibreDwgConverter } from './registerLibreDwg'

/**
 * Properties shown in the display unit and precision. No calibration: entity
 * data is in model units, calibration corrects on-screen picks (e.g. paper space).
 */
const LENGTH_PROPERTIES = new Set([
  'length',
  'arcLength',
  'perimeter',
  'radius',
  'diameter',
  'majorAxisRadius',
  'minorAxisRadius',
  'width',
  'height',
  'thickness',
  'textHeight',
  'startWidth',
  'endWidth',
  'definedWidth',
  'textWidth',
  'tableWidth',
  'tableHeight',
  'columnWidth',
  'columnGutter',
  'columnSpacing',
  'rowSpacing',
  'doglegLength',
  'landingGap',
  'arrowheadSize',
  'offsetFromArc'
])
/** Angles stored in radians (`totalAngle` comes in degrees). */
const ANGLE_PROPERTIES = new Set([
  'startAngle',
  'endAngle',
  'rotation',
  'textRotation',
  'ecsRotation',
  'patternAngle',
  'gradientAngle',
  'snapAngle',
  'viewTwistAngle'
])
/** Positions in the drawing: file units, never converted nor calibrated. */
const COORDINATE_PROPERTY =
  /^(?:[xyz]|elevation|(?:position|center|start|end|location|basePoint|alignmentPoint|landingPoint|textLocation|startPosition|viewCenter|viewTarget)[XYZ]|(?:front|back)ClipZ)$/

interface CadLayerInfo {
  name: string
  color: string
  cssColor: string
  isOff: boolean
  isLocked: boolean
  isHidden: boolean
  isInUse: boolean
  isPlottable: boolean
  linetype: string
  lineWeight: number
}

interface CadLayoutInfo {
  name: string
  tabOrder: number
  isActive: boolean
}

type CadPropertyType =
  | 'array'
  | 'string'
  | 'int'
  | 'float'
  | 'enum'
  | 'color'
  | 'transparency'
  | 'layer'
  | 'linetype'
  | 'lineweight'
  | 'boolean'

interface CadPropertyItem {
  label: string
  value: string
  rawValue: number | string | boolean | null
  propertyType: CadPropertyType
}

interface CadPropertyCategory {
  categoryName: string
  properties: CadPropertyItem[]
}

interface CadSelectedEntity {
  type: string
  name?: string
  layer: string
  objectId: string
  categories: CadPropertyCategory[]
}

interface CadDocumentUnits {
  insunits: number
  insunitsName: string
  measurement: 'imperial' | 'metric'
  unitSuffix: string
}

type CadMeasureUnit = 'mm' | 'cm' | 'm' | 'ft'

/** INSUNITS code of each unit the host offers for calibration. */
const CAD_MEASURE_UNIT_CODES: Record<CadMeasureUnit, number> = {
  mm: 4,
  cm: 5,
  m: 6,
  ft: 2
}

/** Display unit of the measurements: `'drawing'` follows the file/calibration. */
interface CadDisplayUnits {
  unit: CadMeasureUnit | 'drawing'
  /** Decimal places (LUPREC override); `null` follows the drawing. */
  precision: number | null
}

/** Calibration of the active layout: 1 drawing unit = `factor` `unit`. */
interface CadMeasureScale {
  factor: number
  unit: CadMeasureUnit
}

/** Two points picked for calibration, measured in drawing units. */
interface CadCalibrationPick {
  distance: number
  /** Distance as the measurements show it now (current scale and units). */
  label: string
}

/**
 * Picks the two calibration points with the measurement snap and preview and
 * hands the distance to the host, which asks for the real length. The picked
 * segment stays on screen until {@link endPreview}.
 */
class CoordlyCalibratePickCmd extends AcApMeasureDrawCmd {
  private pending?: (pick: CadCalibrationPick | null) => void
  private preview?: AcApMeasureSegmentPreview

  endPreview() {
    this.preview?.dispose()
    this.preview = undefined
  }

  /** Resolves with the next pick; a pick already waiting resolves `null`. */
  waitForPick(): Promise<CadCalibrationPick | null> {
    this.pending?.(null)
    this.endPreview()
    return new Promise(resolve => {
      this.pending = resolve
    })
  }

  async execute(context: AcApContext) {
    let pick: CadCalibrationPick | null = null
    try {
      await this.withMeasureInput(context, async () => {
        const picked = await acapPickMeasureSegment(context)
        if (!picked || !('distance' in picked)) return
        if (picked.distance > 0) {
          this.preview = new AcApMeasureSegmentPreview(
            context.view as AcTrView2d,
            context.doc.database,
            picked
          )
        }
        pick = {
          distance: picked.distance,
          label: formatMeasurementLength(context.doc.database, picked.distance)
        }
      })
    } finally {
      this.pending?.(pick)
      this.pending = undefined
    }
  }
}

interface CadSelectionData {
  entities: CadSelectedEntity[]
  count: number
  units: CadDocumentUnits
}

class CadViewerApp {
  private container: HTMLDivElement
  private isInitialized: boolean = false

  constructor() {
    this.container = document.getElementById('cad-container') as HTMLDivElement
    this.loadFile('<!FILE_NAME!>', '<!FILE_URL!>')
  }

  private initialize() {
    if (!this.isInitialized) {
      try {
        AcApSettingManager.instance.isShowToolbar = true
        AcApSettingManager.instance.isShowCommandLine = false
        AcApSettingManager.instance.isShowCoordinate = true
        AcApSettingManager.instance.isShowShortCutToolbar = false

        // cad-simple-viewer no longer registers a DWG converter by default
        // (LibreDWG is GPL), so the host has to opt in explicitly.
        const dwgParserUrl = '/workers/libredwg-parser-worker.js'
        registerLibreDwgConverter(dwgParserUrl)

        AcApDocManager.createInstance({
          container: this.container,
          autoResize: true,
          baseUrl: '<!BASE_URL!>',
          // The host app draws its own toolbar and panels.
          simpleUi: false,
          webworkerFileUrls: {
            mtextRender: '/workers/mtext-renderer-worker.js',
            dwgParser: dwgParserUrl
          }
        })

        AcApDocManager.instance.events.documentActivated.addEventListener(
          args => {
            document.title = args.doc.docTitle
          }
        )

        // The host draws its own loading in place of the engine busy overlay
        eventBus.on('busy-indicator', ({ visible }) => {
          window.dispatchEvent(
            new CustomEvent('cad-busy-changed', { detail: { visible } })
          )
        })

        // Expose command API for host application (e.g. Coordly React)
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        ;(window as any).cadExec = (cmd: string) =>
          AcApDocManager.instance.sendStringToExecute(cmd)
        // Expose viewer instance for host application (e.g. Coordly React)
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        ;(window as any).viewerInstance = AcApDocManager.instance

        const calibratePick = new CoordlyCalibratePickCmd()
        AcApDocManager.instance.commandManager.addCommand(
          'USER',
          'coordlycalibratepick',
          'coordlycalibratepick',
          calibratePick
        )
        const emitMeasureScale = () => {
          window.dispatchEvent(
            new CustomEvent('cad-measure-scale-changed', {
              detail: this.getMeasureScale()
            })
          )
        }
        subscribeMeasurementCalibration(emitMeasureScale)
        // Calibration is per layout: the indicator follows the active one.
        acdbHostApplicationServices().layoutManager.events.layoutSwitched.addEventListener(
          () => {
            calibratePick.endPreview()
            queueMicrotask(emitMeasureScale)
          }
        )

        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        ;(window as any).helpers = {
          switchLayout: (layoutName: string) => {
            acdbHostApplicationServices().layoutManager.setCurrentLayout(
              layoutName
            )
          },
          getLayouts: (): CadLayoutInfo[] => {
            const db = acdbHostApplicationServices().workingDatabase
            const layoutDict = db.objects.layout
            const currentSpaceId = db.currentSpaceId

            const layouts: CadLayoutInfo[] = []
            for (const layout of layoutDict.newIterator()) {
              const isActive = layout.blockTableRecordId === currentSpaceId

              let hasEntities = false
              const btr = db.tables.blockTable.getIdAt(
                layout.blockTableRecordId
              )
              if (btr) {
                for (const _entity of btr.newIterator()) {
                  hasEntities = true
                  break
                }
              }

              // mantém o layout ativo mesmo se vazio, pra nunca ficar sem seleção
              if (!hasEntities && !isActive) continue

              layouts.push({
                name: layout.layoutName,
                tabOrder: layout.tabOrder,
                isActive
              })
            }

            return layouts.sort((a, b) => a.tabOrder - b.tabOrder)
          },
          getLayers: (): CadLayerInfo[] => {
            const db = AcApDocManager.instance.curDocument.database
            const layers: CadLayerInfo[] = []

            for (const layer of db.tables.layerTable.newIterator()) {
              layers.push({
                name: layer.name,
                color: layer.color.toString(),
                cssColor: layer.color.cssColor || '#FFFFFF',
                isOff: layer.isOff,
                isLocked: layer.isLocked,
                isHidden: layer.isHidden,
                isInUse: layer.isInUse,
                isPlottable: layer.isPlottable,
                linetype: layer.linetype,
                lineWeight: layer.lineWeight
              })
            }

            return layers.sort((a, b) => a.name.localeCompare(b.name))
          },
          setLayerVisibility: (layerName: string, visible: boolean) => {
            const db = AcApDocManager.instance.curDocument.database
            const layer = db.tables.layerTable.getAt(layerName)
            if (!layer) return

            layer.isOff = !visible
            const view = AcApDocManager.instance.curView
            if (view) {
              view.updateLayer(layer, { isOff: !visible })
            }
            window.dispatchEvent(new CustomEvent('cad-layers-changed'))
          },
          setLayerLock: (layerName: string, locked: boolean) => {
            const db = AcApDocManager.instance.curDocument.database
            const layer = db.tables.layerTable.getAt(layerName)
            if (!layer) return

            layer.isLocked = locked
            window.dispatchEvent(new CustomEvent('cad-layers-changed'))
          },
          getSelectedEntitiesProperties: (): CadSelectionData | null => {
            return this.buildSelectionData()
          },
          /**
           * @deprecated Use getSelectedEntitiesProperties() instead.
           */
          getSelectedEntityProperties: (): CadSelectedEntity | null => {
            const data = this.buildSelectionData()
            return data?.entities[data.entities.length - 1] ?? null
          },
          /** Entity length in the display unit (no calibration; see LENGTH_PROPERTIES). */
          formatLength: (value: number): string => {
            const db = AcApDocManager.instance.curDocument?.database
            if (!db) return String(value)
            return formatUncalibratedLength(db, value)
          },
          formatArea: (value: number): string => {
            const db = AcApDocManager.instance.curDocument?.database
            if (!db) return String(value)
            return formatUncalibratedArea(db, value)
          },
          getDocumentUnits: (): CadDocumentUnits | null => {
            const db = AcApDocManager.instance.curDocument?.database
            if (!db) return null
            return this.getDocumentUnits(db)
          },
          /** Picks two points; resolves `null` on Esc or another command. */
          pickCalibrationPoints:
            async (): Promise<CadCalibrationPick | null> => {
              const commandManager = AcApDocManager.instance.commandManager
              if (commandManager.activeCommand)
                await commandManager.cancelActive()
              const pick = calibratePick.waitForPick()
              AcApDocManager.instance.sendStringToExecute(
                'coordlycalibratepick'
              )
              return pick
            },
          setMeasureScale: (factor: number, unit: CadMeasureUnit): boolean => {
            const code = CAD_MEASURE_UNIT_CODES[unit]
            if (code == null) return false
            const ok = setMeasurementCalibration({ factor, unit: code })
            if (ok) {
              calibratePick.endPreview()
              this.refreshMeasureLabels()
            }
            return ok
          },
          /** Removes the picked segment left on screen by `pickCalibrationPoints`. */
          cancelCalibration: () => calibratePick.endPreview(),
          getMeasureScale: (): CadMeasureScale | null => this.getMeasureScale(),
          /**
           * Display unit and precision of the measurements (session only; the
           * document open resets them, so the host reapplies on `cad-file-loaded`).
           */
          setDisplayUnits: ({ unit, precision }: CadDisplayUnits): boolean => {
            const lengthUnit =
              unit === 'drawing'
                ? MEASUREMENT_LENGTH_UNIT_FOLLOW_DRAWING
                : CAD_MEASURE_UNIT_CODES[unit]
            if (lengthUnit == null) return false
            if (precision != null && !(precision >= 0 && precision <= 8)) {
              return false
            }
            // Reset first: `null` precision must drop a previous override.
            resetMeasurementUnitOverride()
            setMeasurementUnitOverride({
              lengthUnit,
              luprec: precision ?? undefined
            })
            this.refreshMeasureLabels()
            window.dispatchEvent(new CustomEvent('cad-measure-units-changed'))
            return true
          },
          getDisplayUnits: (): CadDisplayUnits => {
            const override = getMeasurementUnitOverride()
            const unit =
              (Object.keys(CAD_MEASURE_UNIT_CODES) as CadMeasureUnit[]).find(
                key => CAD_MEASURE_UNIT_CODES[key] === override.lengthUnit
              ) ?? 'drawing'
            return { unit, precision: override.luprec ?? null }
          },
          resetMeasureScale: () => {
            clearMeasurementCalibration()
            this.refreshMeasureLabels()
          }
        }

        this.isInitialized = true
      } catch (error) {
        console.error('Failed to initialize CAD viewer:', error)
      }
    }
  }

  private buildSingleEntityData(
    db: AcDbDatabase,
    id: AcDbObjectId
  ): CadSelectedEntity | null {
    const entity = db.tables.blockTable.modelSpace.getIdAt(id)
    if (!entity) return null

    // Use entity.properties API to get full grouped properties
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const props = (entity as any).properties
    const categories: CadPropertyCategory[] = []

    if (props && props.groups) {
      for (const group of props.groups) {
        const properties: CadPropertyItem[] = []
        for (const prop of group.properties) {
          properties.push(this.buildPropertyItem(db, prop))
        }
        if (properties.length > 0) {
          categories.push({
            categoryName: group.groupName,
            properties
          })
        }
      }
    }

    // Fallback if entity.properties is not available
    if (categories.length === 0) {
      categories.push({
        categoryName: 'Geral',
        properties: [
          this.makeFallbackItem('Tipo', entity.type, 'string'),
          this.makeFallbackItem('Layer', entity.layer, 'layer'),
          this.makeFallbackItem('Cor', entity.color?.toString() ?? '', 'color'),
          this.makeFallbackItem(
            'Tipo de Linha',
            entity.lineType ?? '',
            'linetype'
          ),
          this.makeFallbackItem(
            'Espessura',
            entity.lineWeight ?? null,
            'lineweight'
          )
        ]
      })
    }

    return {
      type: props?.type || entity.type,
      layer: entity.layer,
      objectId: id.toString(),
      categories
    }
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private buildPropertyItem(db: AcDbDatabase, prop: any): CadPropertyItem {
    const propertyType: CadPropertyType = (prop.type ??
      'string') as CadPropertyType
    let rawValue: number | string | boolean | null = null
    let value = ''

    try {
      const raw = prop.accessor?.get()
      if (raw !== undefined && raw !== null) {
        if (typeof raw === 'object') {
          // Color and other object-shaped values fall back to a CSS / string repr
          if ('cssColor' in raw && typeof raw.cssColor === 'string') {
            value = raw.cssColor
            rawValue = raw.cssColor
          } else if (typeof raw.toString === 'function') {
            value = String(raw)
            rawValue = value
          } else {
            value = ''
            rawValue = null
          }
        } else if (typeof raw === 'number') {
          rawValue = raw
          value = this.formatNumberProperty(db, prop.name, propertyType, raw)
        } else if (typeof raw === 'boolean') {
          rawValue = raw
          value = raw ? 'True' : 'False'
        } else {
          rawValue = String(raw)
          value = String(raw)
        }
      }
    } catch {
      value = ''
      rawValue = null
    }

    return {
      label: prop.name,
      value,
      rawValue,
      propertyType
    }
  }

  private makeFallbackItem(
    label: string,
    raw: number | string | boolean | null,
    propertyType: CadPropertyType
  ): CadPropertyItem {
    return {
      label,
      value: raw === null || raw === undefined ? '' : String(raw),
      rawValue: raw,
      propertyType
    }
  }

  private formatNumberProperty(
    db: AcDbDatabase,
    name: string,
    type: CadPropertyType,
    raw: number
  ): string {
    try {
      if (LENGTH_PROPERTIES.has(name)) return formatUncalibratedLength(db, raw)
      if (name === 'area') return formatUncalibratedArea(db, raw)
      if (ANGLE_PROPERTIES.has(name)) return formatMeasurementAngle(db, raw)
      if (name === 'totalAngle') {
        return formatMeasurementAngle(db, (raw * Math.PI) / 180)
      }
    } catch {
      return String(raw)
    }
    if (COORDINATE_PROPERTY.test(name)) return this.formatLengthSafe(db, raw)
    // Counts, normals, factors: plain number, no unit.
    return type === 'int' ? String(raw) : String(Number(raw.toFixed(6)))
  }

  private formatLengthSafe(db: AcDbDatabase, value: number): string {
    try {
      return db.formatter.formatLength(value, { showUnits: true })
    } catch {
      return String(value)
    }
  }

  private getMeasureScale(): CadMeasureScale | null {
    const calibration = getMeasurementCalibration()
    if (!calibration) return null
    const unit = (Object.keys(CAD_MEASURE_UNIT_CODES) as CadMeasureUnit[]).find(
      key => CAD_MEASURE_UNIT_CODES[key] === calibration.unit
    )
    return unit ? { factor: calibration.factor, unit } : null
  }

  private refreshMeasureLabels() {
    const view = AcApDocManager.instance.curView
    const db = AcApDocManager.instance.curDocument?.database
    if (view && db) refreshMeasurementValueLabels(view, db)
  }

  private getDocumentUnits(db: AcDbDatabase): CadDocumentUnits {
    const insunits = db.insunits
    const insunitsName = AcDbUnitsValue[insunits] ?? 'Undefined'
    const measurement: 'imperial' | 'metric' =
      db.measurement === 1 ? 'metric' : 'imperial'

    let unitSuffix = ''
    try {
      const sample = db.formatter.formatLength(1, { showUnits: true })
      // strip leading numeric / sign / fractional parts; keep the unit chars
      unitSuffix = sample.replace(/^[\s\d.,'"+-/]+/, '').trim()
    } catch {
      unitSuffix = ''
    }

    return {
      insunits,
      insunitsName,
      measurement,
      unitSuffix
    }
  }

  private buildSelectionData(ids?: AcDbObjectId[]): CadSelectionData | null {
    const db = AcApDocManager.instance.curDocument?.database
    if (!db) return null

    let resolvedIds = ids
    if (!resolvedIds) {
      const view = AcApDocManager.instance.curView
      if (!view) return null
      resolvedIds = view.selectionSet.ids
    }

    const units = this.getDocumentUnits(db)

    if (!resolvedIds || resolvedIds.length === 0) {
      return {
        entities: [],
        count: 0,
        units
      }
    }

    const entities: CadSelectedEntity[] = []
    for (const id of resolvedIds) {
      const entity = this.buildSingleEntityData(db, id)
      if (entity) entities.push(entity)
    }

    return {
      entities,
      count: entities.length,
      units
    }
  }

  private emitSelectionChanged(data: CadSelectionData | null) {
    const payload = data ?? {
      entities: [],
      count: 0,
      units: this.getEmptyUnits()
    }
    window.dispatchEvent(
      new CustomEvent('cad-selection-changed', {
        detail: {
          entities: payload.entities,
          count: payload.count,
          units: payload.units,
          // legacy field — first entity only (or null)
          entity: payload.entities[0] ?? null
        }
      })
    )
  }

  private getEmptyUnits(): CadDocumentUnits {
    const db = AcApDocManager.instance.curDocument?.database
    return db
      ? this.getDocumentUnits(db)
      : {
          insunits: 0,
          insunitsName: 'Undefined',
          measurement: 'metric',
          unitSuffix: ''
        }
  }

  private setupSelectionEvents() {
    const view = AcApDocManager.instance.curView
    if (!view) return

    const events = view.selectionSet.events

    events.selectionAdded.addEventListener((_args: AcEdSelectionEventArgs) => {
      this.emitSelectionChanged(this.buildSelectionData())
    })

    events.selectionRemoved.addEventListener(() => {
      this.emitSelectionChanged(this.buildSelectionData())
    })
  }

  private async loadFile(fileName: string, fileUrl: string) {
    this.initialize()

    try {
      const res = await fetch(fileUrl)
      if (!res.ok) {
        this.emitFileLoadError(fileName, `HTTP ${res.status}`)
        return
      }
      const blob = await res.blob()

      const fileContent = await this.readBlob(blob)
      const mode = this.resolveMode('<!VIEWER_MODE!>')
      const options: AcApOpenDatabaseOptions = {
        minimumChunkSize: 1000,
        mode,
        // Override line weight display setting to false so that line weights are not displayed by default
        sysVars: {
          lwdisplay: false
        }
      }

      const success = await AcApDocManager.instance.openDocument(
        fileName,
        fileContent,
        options
      )

      if (success) {
        const db = AcApDocManager.instance.curDocument.database

        // Setup selection event forwarding after file is loaded
        this.setupSelectionEvents()

        // Listen for layer modifications and forward to host
        db.events.layerModified.addEventListener(() => {
          window.dispatchEvent(new CustomEvent('cad-layers-changed'))
        })

        console.log(`Successfully loaded: ${fileName}`)
        window.dispatchEvent(new CustomEvent('cad-file-loaded'))
      } else {
        this.emitFileLoadError(fileName, 'open-failed')
      }
    } catch (error) {
      this.emitFileLoadError(fileName, String(error))
    }
  }

  /** The host stops its loading and offers another viewer. */
  private emitFileLoadError(fileName: string, reason: string) {
    console.error(`Failed to load ${fileName}: ${reason}`)
    window.dispatchEvent(
      new CustomEvent('cad-file-load-error', { detail: { fileName, reason } })
    )
  }

  private resolveMode(modeStr: string): AcEdOpenMode {
    switch (modeStr) {
      case 'write':
        return AcEdOpenMode.Write
      case 'review':
        return AcEdOpenMode.Review
      default:
        return AcEdOpenMode.Read
    }
  }

  private readBlob(blob: Blob): Promise<ArrayBuffer> {
    return new Promise((resolve, reject) => {
      const reader = new FileReader()
      reader.onload = () => resolve(reader.result as ArrayBuffer)
      reader.onerror = () => reject(reader.error)
      reader.readAsArrayBuffer(blob)
    })
  }
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', () => {
    new CadViewerApp()
  })
} else {
  new CadViewerApp()
}

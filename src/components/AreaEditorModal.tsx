'use client';

import { useId, useMemo, useRef, useState, type ChangeEvent } from 'react';
import type { Area, FacadeElevationDrawing } from '@/types';
import {
  APARTMENT_UNIT_TYPES,
  AREA_TYPE_DEFINITIONS,
  FACADE_ORIENTATIONS,
  FACADE_TYPES,
  getAreaTypeDefinition,
  customAreaBaseName,
  resolveAreaTypeKey,
  type AreaFormValue,
  type AreaTypeKey,
  type ApartmentUnitType,
  type FacadeOrientation,
  type FacadeType,
} from '@/lib/areas';
import { parseBulkApartmentSchedule, MIN_BULK_APARTMENT_UNITS, MAX_BULK_APARTMENT_UNITS } from '@/lib/apartmentSchedule';
import { formatFloorLabel, getAreaFloor, parseAreaBatchFloors } from '@/lib/unitFloors';
import { ClipboardPaste, FileText, Upload, X } from 'lucide-react';

const FACADE_LEVEL_CUSTOM_VALUE = '__custom__';
const MAX_ELEVATION_FILE_SIZE = 25 * 1024 * 1024;
const ELEVATION_FILE_ACCEPT = '.pdf,image/jpeg,image/png,image/webp,application/pdf';
const ELEVATION_FILE_TYPES = new Set(['application/pdf', 'image/jpeg', 'image/png', 'image/webp']);
const BULK_APARTMENT_PAGE_SIZE = 50;
const MAX_BULK_SCHEDULE_FILE_SIZE = 2 * 1024 * 1024;

function getFacadeTypeValues(value: string): string[] {
  return value.split(',').map((type) => type.trim()).filter(Boolean);
}

function getCustomFacadeType(value: string): string {
  return getFacadeTypeValues(value).find((type) => !FACADE_TYPES.includes(type as FacadeType)) ?? '';
}

type BulkApartmentUnit = {
  id: string;
  unitType: ApartmentUnitType | '';
  areaNumber: string;
};

function createBulkApartmentUnit(): BulkApartmentUnit {
  return {
    id: globalThis.crypto?.randomUUID?.() ?? `unit-${Date.now()}-${Math.random().toString(36).slice(2)}`,
    unitType: '',
    areaNumber: '',
  };
}

function createBulkApartmentUnits(count: number): BulkApartmentUnit[] {
  return Array.from({ length: count }, () => createBulkApartmentUnit());
}

function createElevationDrawingId() {
  return globalThis.crypto?.randomUUID?.() ?? `elevation-${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

function getDefaultDrawingName(fileName: string) {
  return fileName.replace(/\.[^.]+$/, '').trim() || 'Elevation';
}

function inferElevationMimeType(file: File) {
  if (file.type) return file.type;
  return file.name.toLowerCase().endsWith('.pdf') ? 'application/pdf' : '';
}

function isSupportedElevationFile(file: File) {
  const mimeType = inferElevationMimeType(file);
  return ELEVATION_FILE_TYPES.has(mimeType);
}

function formatFileSize(size: number) {
  if (size < 1024 * 1024) {
    return `${Math.max(1, Math.round(size / 1024))} KB`;
  }
  return `${(size / (1024 * 1024)).toFixed(1)} MB`;
}

function readFileAsDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result as string);
    reader.onerror = () => reject(reader.error ?? new Error('Unable to read elevation file.'));
    reader.readAsDataURL(file);
  });
}

type AreaEditorModalProps = {
  open: boolean;
  title: string;
  value: AreaFormValue;
  recentAreaTypeKeys: AreaTypeKey[];
  facadeLevelOptions?: string[];
  existingAreas?: Area[];
  projectFloorLevels?: string[];
  facadeElevationDrawings?: FacadeElevationDrawing[];
  enableFacadeLevelBatch?: boolean;
  lockAreaType?: boolean;
  onChange: (value: AreaFormValue) => void;
  onClose: () => void;
  onSubmit: (values?: AreaFormValue[]) => void | Promise<void>;
  submitLabel: string;
};

export default function AreaEditorModal({
  open,
  title,
  value,
  recentAreaTypeKeys,
  facadeLevelOptions = [],
  existingAreas = [],
  projectFloorLevels = [],
  facadeElevationDrawings = [],
  enableFacadeLevelBatch = false,
  lockAreaType = false,
  onChange,
  onClose,
  onSubmit,
  submitLabel,
}: AreaEditorModalProps) {
  const [levelMode, setLevelMode] = useState('');
  const [elevationError, setElevationError] = useState('');
  const [creationMode, setCreationMode] = useState<'single' | 'multiple'>('single');
  const [quantity, setQuantity] = useState('1');
  const [includeExisting, setIncludeExisting] = useState(false);
  const occupied = useMemo(() => {
    const floors = new Map<string, Set<string>>();
    if (!open || creationMode !== 'multiple' || value.areaTypeKey === 'apartment_unit') return floors;
    for (const area of existingAreas) {
      if (area.deletedAt || resolveAreaTypeKey(area) !== value.areaTypeKey) continue;
      if (value.areaTypeKey === 'custom' && customAreaBaseName(area).toLowerCase() !== value.customAreaName.trim().toLowerCase()) continue;
      const floor = getAreaFloor(area);
      if (!floor) continue;
      const labels = floors.get(floor) ?? new Set<string>();
      labels.add((area.areaNumber ?? '').toLowerCase());
      floors.set(floor, labels);
    }
    return floors;
  }, [existingAreas, open, creationMode, value.areaTypeKey, value.customAreaName]);
  const [selectedAreaFloors, setSelectedAreaFloors] = useState<string[]>([]);
  const [manualAreaFloors, setManualAreaFloors] = useState('');
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState('');
  const [bulkUnitCount, setBulkUnitCount] = useState(String(MIN_BULK_APARTMENT_UNITS));
  const [bulkApartmentUnits, setBulkApartmentUnits] = useState<BulkApartmentUnit[]>(() =>
    createBulkApartmentUnits(MIN_BULK_APARTMENT_UNITS)
  );
  const [bulkUnitPage, setBulkUnitPage] = useState(1);
  const [showBulkScheduleImport, setShowBulkScheduleImport] = useState(false);
  const [bulkScheduleText, setBulkScheduleText] = useState('');
  const [bulkScheduleError, setBulkScheduleError] = useState('');
  const [bulkScheduleStatus, setBulkScheduleStatus] = useState('');
  const [bulkFillUnitType, setBulkFillUnitType] = useState<ApartmentUnitType | ''>('');
  const [customFacadeTypeEnabled, setCustomFacadeTypeEnabled] = useState(
    () => Boolean(getCustomFacadeType(value.areaNumber))
  );
  const [customFacadeType, setCustomFacadeType] = useState(() => getCustomFacadeType(value.areaNumber));
  const elevationInputRef = useRef<HTMLInputElement | null>(null);
  const bulkScheduleFileInputRef = useRef<HTMLInputElement | null>(null);
  const areaTypeId = useId();
  const floorOptionsId = useId();
  const manualFloorsHelpId = useId();
  const orderedAreaTypes = useMemo(() => {
    const preferredOrder: AreaTypeKey[] = ['apartment_unit', 'custom'];
    const recentSet = new Set(recentAreaTypeKeys);
    const preferred = preferredOrder
      .filter((key) => !recentSet.has(key))
      .map((key) => AREA_TYPE_DEFINITIONS.find((definition) => definition.key === key))
      .filter((definition): definition is (typeof AREA_TYPE_DEFINITIONS)[number] => !!definition);
    const recent = recentAreaTypeKeys
      .map((key) => AREA_TYPE_DEFINITIONS.find((definition) => definition.key === key))
      .filter((definition): definition is (typeof AREA_TYPE_DEFINITIONS)[number] => !!definition);

    const alphabetical = [...AREA_TYPE_DEFINITIONS]
      .filter((definition) => !recentSet.has(definition.key) && !preferredOrder.includes(definition.key))
      .sort((a, b) => a.label.localeCompare(b.label));

    return [...recent, ...preferred, ...alphabetical];
  }, [recentAreaTypeKeys]);

  if (!open) return null;

  const selectedDefinition = getAreaTypeDefinition(value.areaTypeKey);
  const selectedOrientation = selectedDefinition.key === 'facade' ? (value.unitType as FacadeOrientation | '') : '';
  const selectedLevelMode = value.facadeLevel.trim()
    ? facadeLevelOptions.includes(value.facadeLevel.trim())
      ? value.facadeLevel.trim()
      : FACADE_LEVEL_CUSTOM_VALUE
    : levelMode;
  const selectedFacadeLevels = value.facadeLevel.split(',').map((level) => level.trim()).filter(Boolean);
  const selectedFacadeLevelSet = new Set(selectedFacadeLevels);
  const selectedFacadeTypes = getFacadeTypeValues(value.areaNumber);
  const matchingElevationDrawings = selectedOrientation
    ? facadeElevationDrawings.filter((drawing) => drawing.orientation === selectedOrientation)
    : [];
  const selectedStoredElevationDrawing =
    value.elevationDrawingId && !value.pendingElevationDrawing
      ? matchingElevationDrawings.find((drawing) => drawing.id === value.elevationDrawingId) ?? null
      : null;
  const selectedElevationDrawing = value.pendingElevationDrawing ?? selectedStoredElevationDrawing;
  const canChooseCreationMode = !lockAreaType && !selectedDefinition.requiresOrientation;
  const isApartment = selectedDefinition.key === 'apartment_unit';
  const areaNoun = isApartment ? 'unit' : 'area';
  const isBulkCreation = canChooseCreationMode && creationMode === 'multiple';
  const isBulkApartmentCreation = isBulkCreation && isApartment;
  const isBulkAreaCreation = isBulkCreation && !isApartment;
  const showSingleAreaDetails = !selectedDefinition.requiresOrientation && !isBulkCreation;
  const { floors: manualFloors, error: manualFloorsError } = parseAreaBatchFloors(manualAreaFloors);
  const selectedAreaFloorSet = new Set(selectedAreaFloors);
  const selectedProjectFloors = projectFloorLevels.filter((floor) => selectedAreaFloorSet.has(floor));
  const allProjectFloorsSelected = selectedProjectFloors.length === projectFloorLevels.length;
  const requested = [...new Set([...selectedProjectFloors, ...manualFloors])];
  const batchFloors = requested.filter(floor => includeExisting || !occupied.has(floor));
  const skipped = requested.length - batchFloors.length;
  const perFloor = Number(quantity);
  const roomCount = perFloor * batchFloors.length;
  const invalidQuantity = !Number.isInteger(perFloor) || perFloor < 1 || roomCount > 5000 || perFloor > 5000;
  let addLabel = submitLabel;
  if (isBulkApartmentCreation) addLabel = `Add ${bulkApartmentUnits.length} Units`;
  if (isBulkAreaCreation && !invalidQuantity && roomCount > 0) {
    addLabel = roomCount === 1 ? 'Add 1 Area' : `Add ${roomCount} Areas`;
  }
  const normalizedBulkUnitNumbers = bulkApartmentUnits.map((unit) => unit.areaNumber.trim().toLocaleLowerCase());
  const bulkUnitNumberCounts = new Map<string, number>();
  normalizedBulkUnitNumbers.forEach((unitNumber) => {
    if (unitNumber) {
      bulkUnitNumberCounts.set(unitNumber, (bulkUnitNumberCounts.get(unitNumber) ?? 0) + 1);
    }
  });
  const duplicateBulkUnitNumbers = new Set(
    [...bulkUnitNumberCounts.entries()]
      .filter(([, count]) => count > 1)
      .map(([unitNumber]) => unitNumber)
  );
  const parsedBulkUnitCount = Number.parseInt(bulkUnitCount, 10);
  const isBulkUnitCountValid =
    Number.isInteger(parsedBulkUnitCount) &&
    parsedBulkUnitCount >= MIN_BULK_APARTMENT_UNITS &&
    parsedBulkUnitCount <= MAX_BULK_APARTMENT_UNITS &&
    parsedBulkUnitCount === bulkApartmentUnits.length;
  const hasIncompleteBulkApartmentUnits = bulkApartmentUnits.some(
    (unit) => !unit.unitType || !unit.areaNumber.trim()
  );
  const hasDuplicateBulkApartmentUnits = duplicateBulkUnitNumbers.size > 0;
  const bulkUnitPageCount = Math.max(1, Math.ceil(bulkApartmentUnits.length / BULK_APARTMENT_PAGE_SIZE));
  const activeBulkUnitPage = Math.min(bulkUnitPage, bulkUnitPageCount);
  const firstVisibleBulkUnitIndex = (activeBulkUnitPage - 1) * BULK_APARTMENT_PAGE_SIZE;
  const visibleBulkApartmentUnits = bulkApartmentUnits.slice(
    firstVisibleBulkUnitIndex,
    firstVisibleBulkUnitIndex + BULK_APARTMENT_PAGE_SIZE
  );

  function handleBulkUnitCountChange(nextValue: string) {
    const digitsOnly = nextValue.replace(/\D/g, '');
    setBulkUnitCount(digitsOnly);
    setBulkScheduleStatus('');
    const parsedCount = Number.parseInt(digitsOnly, 10);
    if (
      !Number.isInteger(parsedCount) ||
      parsedCount < MIN_BULK_APARTMENT_UNITS ||
      parsedCount > MAX_BULK_APARTMENT_UNITS
    ) {
      return;
    }

    setBulkApartmentUnits((current) => {
      if (current.length === parsedCount) return current;
      if (current.length > parsedCount) return current.slice(0, parsedCount);
      return [...current, ...createBulkApartmentUnits(parsedCount - current.length)];
    });
    setBulkUnitPage((currentPage) =>
      Math.min(currentPage, Math.max(1, Math.ceil(parsedCount / BULK_APARTMENT_PAGE_SIZE)))
    );
  }

  function updateBulkApartmentUnit(index: number, patch: Partial<Omit<BulkApartmentUnit, 'id'>>) {
    setBulkApartmentUnits((current) =>
      current.map((unit, unitIndex) => (unitIndex === index ? { ...unit, ...patch } : unit))
    );
  }

  function applyBulkApartmentSchedule(scheduleText: string) {
    setBulkScheduleText(scheduleText);
    const result = parseBulkApartmentSchedule(scheduleText);
    if (result.error) {
      setBulkScheduleError(result.error);
      setBulkScheduleStatus('');
      setShowBulkScheduleImport(true);
      return;
    }

    const importedUnits = result.units.map((unit) => ({ ...createBulkApartmentUnit(), ...unit }));
    setBulkApartmentUnits(importedUnits);
    setBulkUnitCount(String(importedUnits.length));
    setBulkUnitPage(1);
    setBulkScheduleError('');
    setBulkScheduleStatus(`Imported ${importedUnits.length.toLocaleString()} units.`);
    setShowBulkScheduleImport(false);
  }

  async function handleBulkScheduleFileChange(event: ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (!file) return;

    if (file.size > MAX_BULK_SCHEDULE_FILE_SIZE) {
      setBulkScheduleError('Use a schedule file under 2 MB.');
      setBulkScheduleStatus('');
      setShowBulkScheduleImport(true);
      return;
    }

    try {
      applyBulkApartmentSchedule(await file.text());
    } catch (error) {
      console.error('Failed to read unit schedule:', error);
      setBulkScheduleError('Unable to read that schedule file.');
      setBulkScheduleStatus('');
    }
  }

  function fillBlankBulkUnitTypes(scope: 'page' | 'all') {
    if (!bulkFillUnitType) return;
    const pageStart = firstVisibleBulkUnitIndex;
    const pageEnd = pageStart + BULK_APARTMENT_PAGE_SIZE;
    setBulkApartmentUnits((current) =>
      current.map((unit, index) => {
        const isInScope = scope === 'all' || (index >= pageStart && index < pageEnd);
        return isInScope && !unit.unitType ? { ...unit, unitType: bulkFillUnitType } : unit;
      })
    );
  }

  function handleClose() {
    onClose();
  }

  async function handleSubmit() {
    if (lockAreaType) {
      onSubmit();
      return;
    }
    if (isSubmitting) return;

    let forms: AreaFormValue[] | undefined;
    if (isBulkApartmentCreation) {
      if (!isBulkUnitCountValid || hasIncompleteBulkApartmentUnits || hasDuplicateBulkApartmentUnits) return;
      forms = bulkApartmentUnits.map((unit) => ({
        ...value,
        areaTypeKey: 'apartment_unit',
        unitType: unit.unitType,
        areaNumber: unit.areaNumber.trim(),
        unitFloor: undefined,
        customAreaName: '',
        facadeLevel: '',
        facadeLevelMode: '',
        elevationDrawingId: '',
        pendingElevationDrawing: null,
      }));
    } else if (isBulkAreaCreation) {
      if (manualFloorsError || invalidQuantity || !batchFloors.length) return;
      forms = batchFloors.flatMap(unitFloor => {
        const floor = formatFloorLabel(unitFloor);
        const labels = occupied.get(unitFloor);
        let number = 0;
        return Array.from({ length: perFloor }, () => {
          let areaNumber = floor;
          if (perFloor > 1 || labels) {
            do {
              number++;
              const suffix = number <= 26 ? String.fromCharCode(64 + number) : String(number);
              areaNumber = floor + ' - ' + suffix;
            } while (labels?.has(areaNumber.toLowerCase()));
          }
          return { ...value, unitFloor, areaNumber };
        });
      });
    }

    setIsSubmitting(true);
    setSubmitError('');
    try {
      await onSubmit(forms);
    } catch (error) {
      console.error('Failed to add areas:', error);
      setSubmitError('Could not add the selected areas. Try again.');
    } finally {
      setIsSubmitting(false);
    }
  }

  async function handleElevationFileChange(event: ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (!file) return;

    if (!selectedOrientation) {
      setElevationError('Select an orientation before uploading an elevation.');
      return;
    }

    if (!isSupportedElevationFile(file)) {
      setElevationError('Upload a PDF, JPG, PNG, or WebP elevation.');
      return;
    }

    if (file.size > MAX_ELEVATION_FILE_SIZE) {
      setElevationError('Use an elevation file under 25 MB.');
      return;
    }

    try {
      const now = new Date();
      const drawing: FacadeElevationDrawing = {
        id: createElevationDrawingId(),
        orientation: selectedOrientation,
        name: getDefaultDrawingName(file.name),
        fileName: file.name,
        mimeType: inferElevationMimeType(file),
        size: file.size,
        dataUrl: await readFileAsDataUrl(file),
        createdAt: now,
        updatedAt: now,
      };
      setElevationError('');
      onChange({
        ...value,
        elevationDrawingId: drawing.id,
        pendingElevationDrawing: drawing,
      });
    } catch (error) {
      console.error('Failed to read elevation file:', error);
      setElevationError('Unable to read that elevation file.');
    }
  }

  return (
    <div className="modal-overlay fixed inset-0 z-50 flex items-start justify-center overflow-y-auto p-4">
      <div className={`modal-panel my-4 w-full rounded-[1.9rem] p-6 ${isBulkApartmentCreation ? 'max-w-2xl' : 'max-w-md'}`}>
        <h2 className="mb-1 text-xl font-semibold tracking-[-0.02em] text-gray-900 dark:text-white">{title}</h2>
        <p className="mb-5 text-sm text-gray-500 dark:text-gray-400">
          {lockAreaType ? 'Update the label details for this area.' : 'Choose the area type and label details.'}
        </p>

        <fieldset className="space-y-4" disabled={isSubmitting}>
          {!lockAreaType ? (
            <div>
              <label htmlFor={areaTypeId} className="mb-2 block text-sm font-medium text-gray-700 dark:text-gray-300">
                Area
              </label>
              <select
                id={areaTypeId}
                value={value.areaTypeKey}
                onChange={(e) => {
                  const nextAreaType = e.target.value as AreaTypeKey;
                  const keepsFacadeFields = nextAreaType === 'facade';
                  const nextUnitType =
                    nextAreaType === 'apartment_unit'
                      ? APARTMENT_UNIT_TYPES.includes(value.unitType as ApartmentUnitType)
                        ? value.unitType
                        : ''
                      : keepsFacadeFields && FACADE_ORIENTATIONS.includes(value.unitType as FacadeOrientation)
                        ? value.unitType
                        : '';
                  const keepsElevationDrawing = keepsFacadeFields && Boolean(nextUnitType);
                  setLevelMode('');
                  setElevationError('');
                  setCreationMode('single');
                  setSelectedAreaFloors([]);
                  setManualAreaFloors('');
                  setIncludeExisting(false);
                  setQuantity('1');
                  if (!keepsFacadeFields) {
                    setCustomFacadeTypeEnabled(false);
                    setCustomFacadeType('');
                  }
                  onChange({
                    ...value,
                    areaTypeKey: nextAreaType,
                    unitType: nextUnitType,
                    customAreaName: nextAreaType === 'custom' ? value.customAreaName : '',
                    areaNumber: keepsFacadeFields ? value.areaNumber : '',
                    facadeLevel: keepsFacadeFields ? value.facadeLevel : '',
                    facadeLevelMode: keepsFacadeFields
                      ? enableFacadeLevelBatch
                        ? 'yes'
                        : value.facadeLevelMode
                      : '',
                    elevationDrawingId: keepsElevationDrawing ? value.elevationDrawingId : '',
                    pendingElevationDrawing: keepsElevationDrawing ? value.pendingElevationDrawing ?? null : null,
                  });
                }}
                className="field-shell"
              >
                {orderedAreaTypes.map((definition) => (
                  <option key={definition.key} value={definition.key}>
                    {definition.label}
                  </option>
                ))}
              </select>
            </div>
          ) : (
            <div>
              <label className="mb-2 block text-sm font-medium text-gray-700 dark:text-gray-300">
                Area
              </label>
              <div className="field-shell flex items-center justify-between gap-3">
                <span>{selectedDefinition.label}</span>
                <span className="rounded-full bg-black/[0.04] px-2.5 py-1 text-[11px] font-semibold text-gray-500 dark:bg-white/[0.08] dark:text-gray-400">
                  Locked
                </span>
              </div>
            </div>
          )}

          {canChooseCreationMode && (
            <div>
              <label className="mb-2 block text-sm font-medium text-gray-700 dark:text-gray-300">
                Add
              </label>
              <div className="grid grid-cols-2 gap-1 rounded-[1rem] soft-control p-1 dark:bg-white/[0.04]">
                {(['single', 'multiple'] as const).map((mode) => {
                  const selected = creationMode === mode;
                  return (
                    <button
                      key={mode}
                      type="button"
                      onClick={() => setCreationMode(mode)}
                      className={`rounded-[0.75rem] px-3 py-2 text-sm font-medium transition ${
                        selected
                          ? 'bg-white text-gray-900 shadow-sm dark:bg-white/[0.12] dark:text-white'
                          : 'text-gray-500 hover:text-gray-900 dark:text-gray-400 dark:hover:text-white'
                      }`}
                      aria-pressed={selected}
                    >
                      {mode === 'single' ? `Single ${areaNoun}` : `Multiple ${areaNoun}s`}
                    </button>
                  );
                })}
              </div>
            </div>
          )}

          {isBulkApartmentCreation && (
            <div className="space-y-4">
              <div>
                <label className="mb-2 block text-sm font-medium text-gray-700 dark:text-gray-300">
                  Number of Units
                </label>
                <input
                  type="number"
                  min={MIN_BULK_APARTMENT_UNITS}
                  max={MAX_BULK_APARTMENT_UNITS}
                  inputMode="numeric"
                  value={bulkUnitCount}
                  onChange={(event) => handleBulkUnitCountChange(event.target.value)}
                  className="field-shell"
                  aria-describedby="bulk-unit-count-help"
                />
                <p id="bulk-unit-count-help" className="mt-2 text-xs text-gray-500 dark:text-gray-400">
                  {isBulkUnitCountValid
                    ? `Supports large projects with up to ${MAX_BULK_APARTMENT_UNITS.toLocaleString()} units.`
                    : `Enter between ${MIN_BULK_APARTMENT_UNITS} and ${MAX_BULK_APARTMENT_UNITS.toLocaleString()} units.`}
                </p>
              </div>

              <div className="rounded-[1rem] soft-control p-3 dark:bg-white/[0.03]">
                <button
                  type="button"
                  onClick={() => {
                    setShowBulkScheduleImport((current) => !current);
                    setBulkScheduleError('');
                  }}
                  className="flex w-full items-center justify-between gap-3 text-left"
                  aria-expanded={showBulkScheduleImport}
                >
                  <span className="flex items-center gap-2 text-sm font-medium text-gray-800 dark:text-gray-200">
                    <ClipboardPaste className="h-4 w-4" />
                    Paste or Import Unit Schedule
                  </span>
                  <span className="text-xs text-gray-500 dark:text-gray-400">
                    {showBulkScheduleImport ? 'Hide' : 'Open'}
                  </span>
                </button>

                {showBulkScheduleImport && (
                  <div className="mt-3 space-y-3">
                    <p className="text-xs text-gray-500 dark:text-gray-400">
                      Paste two columns from Excel or Sheets in either order: unit number and unit type. CSV/TSV headers are allowed.
                    </p>
                    <textarea
                      value={bulkScheduleText}
                      onChange={(event) => {
                        setBulkScheduleText(event.target.value);
                        setBulkScheduleError('');
                        setBulkScheduleStatus('');
                      }}
                      className="field-shell min-h-32 resize-y font-mono text-sm"
                      placeholder={'Unit Number\tUnit Type\n101\tEFF\n102\t1BR\n103\t2BR'}
                      aria-label="Unit schedule"
                    />
                    <div className="flex flex-wrap gap-2">
                      <button
                        type="button"
                        onClick={() => applyBulkApartmentSchedule(bulkScheduleText)}
                        disabled={!bulkScheduleText.trim()}
                        className="rounded-xl bg-zinc-900 px-3 py-2 text-xs font-medium text-white transition hover:bg-black disabled:cursor-not-allowed disabled:opacity-40 dark:bg-white dark:text-gray-900 dark:hover:bg-gray-200"
                      >
                        Import Pasted Rows
                      </button>
                      <button
                        type="button"
                        onClick={() => bulkScheduleFileInputRef.current?.click()}
                        className="flex items-center gap-2 rounded-xl border-0 px-3 py-2 text-xs font-medium text-gray-700 transition hover:bg-black/[0.04] dark:text-gray-300 dark:hover:bg-white/[0.06]"
                      >
                        <Upload className="h-3.5 w-3.5" />
                        Choose CSV / TSV
                      </button>
                      <input
                        ref={bulkScheduleFileInputRef}
                        type="file"
                        accept=".csv,.tsv,.txt,text/csv,text/tab-separated-values,text/plain"
                        className="hidden"
                        onChange={(event) => void handleBulkScheduleFileChange(event)}
                      />
                    </div>
                  </div>
                )}

                {bulkScheduleError && (
                  <p className="mt-2 text-xs text-red-600 dark:text-red-300">{bulkScheduleError}</p>
                )}
                {bulkScheduleStatus && (
                  <p className="mt-2 text-xs font-medium text-emerald-700 dark:text-emerald-300">
                    {bulkScheduleStatus}
                  </p>
                )}
              </div>

              <div>
                <div className="mb-2 flex items-center justify-between gap-3">
                  <span className="text-sm font-medium text-gray-700 dark:text-gray-300">Unit Details</span>
                  <span className="text-xs text-gray-500 dark:text-gray-400">
                    {bulkApartmentUnits.length} units
                  </span>
                </div>
                <div className="mb-3 grid gap-2 rounded-[0.9rem] soft-control p-2 sm:grid-cols-[minmax(0,1fr)_auto_auto] dark:bg-white/[0.03]">
                  <select
                    value={bulkFillUnitType}
                    onChange={(event) => setBulkFillUnitType(event.target.value as ApartmentUnitType)}
                    className="field-shell min-w-0 px-3 py-2 text-sm"
                    aria-label="Unit type to fill"
                  >
                    <option value="">Choose type to fill</option>
                    {APARTMENT_UNIT_TYPES.map((unitType) => (
                      <option key={unitType} value={unitType}>
                        {unitType}
                      </option>
                    ))}
                  </select>
                  <button
                    type="button"
                    onClick={() => fillBlankBulkUnitTypes('page')}
                    disabled={!bulkFillUnitType}
                    className="rounded-xl border-0 px-3 py-2 text-xs font-medium text-gray-700 transition hover:bg-black/[0.04] disabled:cursor-not-allowed disabled:opacity-40 dark:text-gray-300 dark:hover:bg-white/[0.06]"
                  >
                    Fill Page Blanks
                  </button>
                  <button
                    type="button"
                    onClick={() => fillBlankBulkUnitTypes('all')}
                    disabled={!bulkFillUnitType}
                    className="rounded-xl border-0 px-3 py-2 text-xs font-medium text-gray-700 transition hover:bg-black/[0.04] disabled:cursor-not-allowed disabled:opacity-40 dark:text-gray-300 dark:hover:bg-white/[0.06]"
                  >
                    Fill All Blanks
                  </button>
                </div>
                <div className="max-h-[22rem] space-y-2 overflow-y-auto rounded-[1rem] soft-control p-3 dark:bg-white/[0.03]">
                  {visibleBulkApartmentUnits.map((unit, visibleIndex) => {
                    const index = firstVisibleBulkUnitIndex + visibleIndex;
                    const normalizedNumber = unit.areaNumber.trim().toLocaleLowerCase();
                    const hasDuplicateNumber = Boolean(normalizedNumber && duplicateBulkUnitNumbers.has(normalizedNumber));
                    return (
                      <div key={unit.id} className="grid grid-cols-[2rem_minmax(0,0.85fr)_minmax(0,1.15fr)] items-center gap-2">
                        <span className="text-center text-xs font-semibold tabular-nums text-gray-400 dark:text-gray-500">
                          {index + 1}
                        </span>
                        <select
                          value={unit.unitType}
                          onChange={(event) =>
                            updateBulkApartmentUnit(index, {
                              unitType: event.target.value as ApartmentUnitType,
                            })
                          }
                          className="field-shell min-w-0 px-3"
                          aria-label={`Unit ${index + 1} type`}
                        >
                          <option value="">Type</option>
                          {APARTMENT_UNIT_TYPES.map((unitType) => (
                            <option key={unitType} value={unitType}>
                              {unitType}
                            </option>
                          ))}
                        </select>
                        <input
                          type="text"
                          value={unit.areaNumber}
                          onChange={(event) =>
                            updateBulkApartmentUnit(index, { areaNumber: event.target.value })
                          }
                          className={`field-shell min-w-0 px-3 ${hasDuplicateNumber ? 'border-red-500 dark:border-red-400' : ''}`}
                          placeholder="Unit number"
                          aria-label={`Unit ${index + 1} number`}
                          aria-invalid={hasDuplicateNumber}
                        />
                      </div>
                    );
                  })}
                </div>
                {bulkUnitPageCount > 1 && (
                  <div className="mt-3 flex items-center justify-between gap-3">
                    <button
                      type="button"
                      onClick={() => setBulkUnitPage((page) => Math.max(1, page - 1))}
                      disabled={activeBulkUnitPage === 1}
                      className="rounded-xl border-0 px-3 py-2 text-xs font-medium text-gray-700 transition hover:bg-black/[0.04] disabled:cursor-not-allowed disabled:opacity-40 dark:text-gray-300 dark:hover:bg-white/[0.06]"
                    >
                      Previous 50
                    </button>
                    <span className="text-xs tabular-nums text-gray-500 dark:text-gray-400">
                      Page {activeBulkUnitPage} of {bulkUnitPageCount}
                    </span>
                    <button
                      type="button"
                      onClick={() => setBulkUnitPage((page) => Math.min(bulkUnitPageCount, page + 1))}
                      disabled={activeBulkUnitPage === bulkUnitPageCount}
                      className="rounded-xl border-0 px-3 py-2 text-xs font-medium text-gray-700 transition hover:bg-black/[0.04] disabled:cursor-not-allowed disabled:opacity-40 dark:text-gray-300 dark:hover:bg-white/[0.06]"
                    >
                      Next 50
                    </button>
                  </div>
                )}
                {hasDuplicateBulkApartmentUnits && (
                  <p className="mt-2 text-xs text-red-600 dark:text-red-300">
                    Each unit number must be unique in this batch.
                  </p>
                )}
              </div>
            </div>
          )}

          {selectedDefinition.requiresUnitType && !isBulkApartmentCreation && (
            <div>
              <label className="mb-2 block text-sm font-medium text-gray-700 dark:text-gray-300">
                Unit Type
              </label>
              <select
                value={value.unitType}
                onChange={(e) =>
                  onChange({
                    ...value,
                    unitType: e.target.value as ApartmentUnitType,
                  })
                }
                className="field-shell"
              >
                <option value="">Select unit type</option>
                {APARTMENT_UNIT_TYPES.map((unitType) => (
                  <option key={unitType} value={unitType}>
                    {unitType}
                  </option>
                ))}
              </select>
            </div>
          )}

          {selectedDefinition.requiresOrientation && (
            <div>
              <label className="mb-2 block text-sm font-medium text-gray-700 dark:text-gray-300">
                Orientation
              </label>
              <select
                value={value.unitType}
                onChange={(e) => {
                  const nextOrientation = e.target.value as FacadeOrientation;
                  setElevationError('');
                  onChange({
                    ...value,
                    unitType: nextOrientation,
                    elevationDrawingId: '',
                    pendingElevationDrawing: null,
                  });
                }}
                className="field-shell"
              >
                <option value="">Select orientation</option>
                {FACADE_ORIENTATIONS.map((orientation) => (
                  <option key={orientation} value={orientation}>
                    {orientation}
                  </option>
                ))}
              </select>
            </div>
          )}

          {selectedDefinition.requiresOrientation && enableFacadeLevelBatch && (
            <div>
              <label className="mb-2 block text-sm font-medium text-gray-700 dark:text-gray-300">
                Levels
              </label>
              {facadeLevelOptions.length > 0 ? (
                <div className="grid grid-cols-2 gap-2 rounded-[1rem] soft-control p-3 dark:bg-white/[0.05]">
                  {facadeLevelOptions.map((level) => {
                    const selected = selectedFacadeLevelSet.has(level);
                    return (
                      <label key={level} className="flex cursor-pointer items-center gap-2 rounded-[0.75rem] px-2 py-1.5 text-sm text-gray-800 transition hover:bg-black/[0.04] dark:text-gray-200 dark:hover:bg-white/[0.06]">
                        <input
                          type="checkbox"
                          checked={selected}
                          onChange={() => {
                            const next = selected
                              ? selectedFacadeLevels.filter((entry) => entry !== level)
                              : [...selectedFacadeLevels, level];
                            onChange({ ...value, facadeLevelMode: 'yes', facadeLevel: next.join(',') });
                          }}
                          className="h-4 w-4 accent-[var(--accent)]"
                        />
                        <span>{level}</span>
                      </label>
                    );
                  })}
                </div>
              ) : (
                <p className="mt-2 text-xs text-gray-500 dark:text-gray-400">
                  Set a project level range first to create facade levels.
                </p>
              )}
              {facadeLevelOptions.length > 0 && selectedFacadeLevels.length === 0 && (
                <p className="mt-2 text-xs text-gray-500 dark:text-gray-400">
                  Pick at least one floor for this facade inspection.
                </p>
              )}
            </div>
          )}

          {selectedDefinition.requiresOrientation && !enableFacadeLevelBatch && (
            <div>
              <label className="mb-2 block text-sm font-medium text-gray-700 dark:text-gray-300">
                Level
              </label>
              <select
                value={selectedLevelMode}
                onChange={(e) => {
                  setLevelMode(e.target.value);
                  onChange({
                    ...value,
                    facadeLevel:
                      e.target.value === FACADE_LEVEL_CUSTOM_VALUE
                        ? value.facadeLevel
                        : e.target.value,
                  });
                }}
                className="field-shell"
              >
                <option value="">Select level</option>
                {facadeLevelOptions.map((level) => (
                  <option key={level} value={level}>
                    {level}
                  </option>
                ))}
                <option value={FACADE_LEVEL_CUSTOM_VALUE}>Custom</option>
              </select>
              {selectedLevelMode === FACADE_LEVEL_CUSTOM_VALUE && (
                <input
                  type="text"
                  value={value.facadeLevel}
                  onChange={(e) =>
                    onChange({
                      ...value,
                      facadeLevel: e.target.value,
                    })
                  }
                  className="field-shell mt-2"
                  placeholder="Type floor or level"
                />
              )}
            </div>
          )}

          {selectedDefinition.requiresFacadeType && (
            <div>
              <label className="mb-2 block text-sm font-medium text-gray-700 dark:text-gray-300">
                Type
              </label>
              <div className="flex flex-col gap-2 rounded-[1rem] soft-control px-4 py-3 dark:bg-white/[0.05]">
                {FACADE_TYPES.map((type) => {
                  const selected = selectedFacadeTypes.includes(type);
                  return (
                    <label key={type} className="flex cursor-pointer items-center gap-3">
                      <input
                        type="checkbox"
                        checked={selected}
                        onChange={() => {
                          const current = getFacadeTypeValues(value.areaNumber);
                          const next = selected
                            ? current.filter((t) => t !== type)
                            : [...current, type];
                          onChange({ ...value, areaNumber: next.join(',') });
                        }}
                        className="h-4 w-4 accent-[var(--accent)]"
                      />
                      <span className="text-sm text-gray-800 dark:text-gray-200">{type}</span>
                    </label>
                  );
                })}
                <label className="flex cursor-pointer items-center gap-3">
                  <input
                    type="checkbox"
                    checked={customFacadeTypeEnabled}
                    onChange={(event) => {
                      const enabled = event.target.checked;
                      setCustomFacadeTypeEnabled(enabled);
                      const standardTypes = getFacadeTypeValues(value.areaNumber).filter((type) =>
                        FACADE_TYPES.includes(type as FacadeType)
                      );
                      onChange({
                        ...value,
                        areaNumber: [
                          ...standardTypes,
                          ...(enabled && customFacadeType.trim() ? [customFacadeType.trim()] : []),
                        ].join(','),
                      });
                    }}
                    className="h-4 w-4 accent-[var(--accent)]"
                  />
                  <span className="text-sm text-gray-800 dark:text-gray-200">Custom</span>
                </label>
                {customFacadeTypeEnabled && (
                  <input
                    type="text"
                    value={customFacadeType}
                    onChange={(event) => {
                      const nextCustomType = event.target.value.replace(/,/g, ' ');
                      setCustomFacadeType(nextCustomType);
                      const standardTypes = getFacadeTypeValues(value.areaNumber).filter((type) =>
                        FACADE_TYPES.includes(type as FacadeType)
                      );
                      onChange({
                        ...value,
                        areaNumber: [...standardTypes, ...(nextCustomType.trim() ? [nextCustomType.trim()] : [])].join(','),
                      });
                    }}
                    className="field-shell mt-1"
                    placeholder="Enter custom facade type"
                    aria-label="Custom facade type name"
                  />
                )}
              </div>
            </div>
          )}

          {selectedDefinition.key === 'facade' && (
            <div>
              <label className="mb-2 block text-sm font-medium text-gray-700 dark:text-gray-300">
                Elevation Drawing
              </label>
              <div className="rounded-[1rem] soft-control p-3 dark:bg-white/[0.05]">
                {selectedOrientation ? (
                  <div className="space-y-3">
                    <select
                      value={value.elevationDrawingId}
                      onChange={(e) => {
                        setElevationError('');
                        onChange({
                          ...value,
                          elevationDrawingId: e.target.value,
                          pendingElevationDrawing: null,
                        });
                      }}
                      className="field-shell"
                    >
                      <option value="">No drawing selected</option>
                      {matchingElevationDrawings.map((drawing) => (
                        <option key={drawing.id} value={drawing.id}>
                          {drawing.name}
                        </option>
                      ))}
                    </select>

                    <div className="flex items-center gap-2">
                      <button
                        type="button"
                        onClick={() => elevationInputRef.current?.click()}
                        className="flex h-10 flex-1 items-center justify-center gap-2 soft-control rounded-2xl px-4 text-sm font-medium text-gray-700 transition hover:bg-white dark:text-gray-300 dark:hover:bg-white/[0.08]"
                      >
                        <Upload className="h-4 w-4" />
                        Upload PDF/JPEG
                      </button>
                      {selectedElevationDrawing && (
                        <button
                          type="button"
                          onClick={() => {
                            setElevationError('');
                            onChange({
                              ...value,
                              elevationDrawingId: '',
                              pendingElevationDrawing: null,
                            });
                          }}
                          className="flex h-10 w-10 items-center justify-center soft-control rounded-2xl text-gray-600 transition hover:bg-white hover:text-gray-900 dark:text-gray-300 dark:hover:bg-white/[0.08]"
                          aria-label="Clear elevation drawing"
                        >
                          <X className="h-4 w-4" />
                        </button>
                      )}
                    </div>
                    <input
                      ref={elevationInputRef}
                      type="file"
                      accept={ELEVATION_FILE_ACCEPT}
                      className="hidden"
                      onChange={(event) => void handleElevationFileChange(event)}
                    />

                    {selectedElevationDrawing && (
                      <div className="rounded-[0.9rem] border-0 bg-white/80 p-3 dark:bg-white/[0.05]">
                        <div className="flex items-start gap-2">
                          <FileText className="mt-0.5 h-4 w-4 shrink-0 text-gray-500 dark:text-gray-400" />
                          <div className="min-w-0 flex-1">
                            <div className="truncate text-sm font-medium text-gray-900 dark:text-white">
                              {selectedElevationDrawing.name}
                            </div>
                            <div className="mt-0.5 truncate text-xs text-gray-500 dark:text-gray-400">
                              {selectedElevationDrawing.fileName} - {formatFileSize(selectedElevationDrawing.size)}
                            </div>
                          </div>
                        </div>
                        {value.pendingElevationDrawing && (
                          <input
                            type="text"
                            value={value.pendingElevationDrawing.name}
                            onChange={(e) =>
                              onChange({
                                ...value,
                                pendingElevationDrawing: {
                                  ...value.pendingElevationDrawing!,
                                  name: e.target.value,
                                  updatedAt: new Date(),
                                },
                              })
                            }
                            className="field-shell mt-3"
                            placeholder="Drawing name"
                          />
                        )}
                      </div>
                    )}

                    {elevationError && (
                      <p className="text-xs text-red-600 dark:text-red-300">{elevationError}</p>
                    )}
                  </div>
                ) : (
                  <p className="text-sm text-gray-500 dark:text-gray-400">
                    Select an orientation to choose or upload an elevation.
                  </p>
                )}
              </div>
            </div>
          )}

          {selectedDefinition.requiresCustomName && (
            <div>
              <label className="mb-2 block text-sm font-medium text-gray-700 dark:text-gray-300">
                Area Name
              </label>
              <input
                type="text"
                value={value.customAreaName}
                onChange={(e) =>
                  onChange({
                    ...value,
                    customAreaName: e.target.value,
                  })
                }
                className="field-shell"
                placeholder="Enter custom area name"
              />
            </div>
          )}

          {isBulkAreaCreation && (
            <div className="space-y-3">
              <label className="flex items-center justify-between gap-3 text-sm font-medium">
                Areas per floor
                <input type="number" inputMode="numeric" min="1" max="5000" value={quantity}
                  onChange={event => setQuantity(event.target.value)}
                  className="field-shell max-w-24 text-base" />
              </label>
              {invalidQuantity && <p role="alert">Enter a whole number of at least 1, up to 5,000 areas total.</p>}
              {occupied.size > 0 && <label className="flex min-h-11 items-center gap-2 text-sm">
                <input type="checkbox" checked={includeExisting} onChange={event => setIncludeExisting(event.target.checked)} />
                Add more on floors that already have this area
              </label>}
              {projectFloorLevels.length > 0 && (
                <fieldset className="min-w-0 space-y-2">
                  <legend className="text-sm font-medium text-gray-700 dark:text-gray-300">Project floors</legend>
                  <button
                    type="button"
                    onClick={() => setSelectedAreaFloors(allProjectFloorsSelected ? [] : projectFloorLevels)}
                    className="rounded-xl soft-control px-3 py-2 text-sm font-medium text-gray-700 transition hover:bg-white dark:text-gray-300 dark:hover:bg-white/[0.08]"
                  >
                    {allProjectFloorsSelected ? 'Clear selection' : 'Select all floors'}
                  </button>
                  <div className="grid max-h-56 grid-cols-2 gap-1 overflow-y-auto rounded-[1rem] soft-control p-2">
                    {projectFloorLevels.map((floor) => (
                      <label key={floor} className="flex min-h-10 cursor-pointer items-center gap-2 rounded-xl px-2 py-1.5 text-sm text-gray-800 hover:bg-black/[0.04] dark:text-gray-200 dark:hover:bg-white/[0.06]">
                        <input
                          type="checkbox"
                          checked={selectedAreaFloorSet.has(floor)}
                          onChange={(event) => {
                            const checked = event.target.checked;
                            setSelectedAreaFloors((current) => checked
                              ? [...current, floor]
                              : current.filter((entry) => entry !== floor));
                          }}
                          className="h-4 w-4 shrink-0 accent-[var(--accent)]"
                        />
                        <span className="min-w-0 break-words">{formatFloorLabel(floor)}
                          {occupied.has(floor) && <small className="block">Already exists</small>}
                        </span>
                      </label>
                    ))}
                  </div>
                </fieldset>
              )}
              {skipped > 0 && <p role="status" className="text-sm">Skipping {skipped} occupied {skipped === 1 ? 'floor' : 'floors'}.</p>}
              <div>
                <label className="block text-sm font-medium text-gray-700 dark:text-gray-300">
                  {projectFloorLevels.length > 0 ? 'Other floors (optional)' : 'Floors'}
                  <input
                    type="text"
                    value={manualAreaFloors}
                    onChange={(event) => setManualAreaFloors(event.target.value)}
                    className="field-shell mt-2"
                    placeholder="e.g., 2-5, Roof"
                    aria-describedby={manualFloorsHelpId}
                    aria-invalid={Boolean(manualFloorsError)}
                  />
                </label>
                <p
                  id={manualFloorsHelpId}
                  className={`mt-1 block text-xs ${manualFloorsError ? 'text-red-600 dark:text-red-300' : 'text-gray-500 dark:text-gray-400'}`}
                >
                  {manualFloorsError ?? 'Enter a floor range or separate floors with commas.'}
                </p>
              </div>
            </div>
          )}

          {showSingleAreaDetails && (
            <label className="block text-sm font-medium text-gray-700 dark:text-gray-300">
              {isApartment ? 'Floor override (optional)' : 'Floor (optional)'}
              <input className="field-shell mt-2" list={floorOptionsId} value={value.unitFloor ?? ''} maxLength={40} placeholder={isApartment ? 'Automatic from unit number' : 'e.g., 3 or 3rd Floor'} onChange={(event) => onChange({ ...value, unitFloor: event.target.value })} />
              <span className="mt-1 block text-xs text-gray-500">
                {isApartment
                  ? 'Leave blank for automatic grouping from the unit number.'
                  : 'Assign this area to a floor. You can enter 3rd Floor or choose a project level.'}
              </span>
            </label>
          )}

          {showSingleAreaDetails && (
            <div>
              <label className="mb-2 block text-sm font-medium text-gray-700 dark:text-gray-300">
                {isApartment ? 'Unit Number' : 'Area Number / Label'}
              </label>
              <input
                type="text"
                value={value.areaNumber}
                onChange={(e) =>
                  onChange({
                    ...value,
                    areaNumber: e.target.value,
                  })
                }
                className="field-shell"
                placeholder="e.g., 306, 12F, B1"
              />
              {!isApartment && (
                <p className="mt-1 text-xs text-gray-500 dark:text-gray-400">A label such as 3rd Floor also places the area on Floor 3.</p>
              )}
            </div>
          )}

          {showSingleAreaDetails && (
            <datalist id={floorOptionsId}>
              {projectFloorLevels.map((floor) => <option key={floor} value={floor} />)}
            </datalist>
          )}
        </fieldset>

        {submitError && <p role="alert" className="mt-4 text-sm text-red-600 dark:text-red-300">{submitError}</p>}

        <div className="mt-6 flex gap-3">
          <button
            onClick={handleClose}
            disabled={isSubmitting}
            className="flex-1 soft-control rounded-2xl px-4 py-3 font-medium text-gray-700 transition hover:bg-white disabled:opacity-50 dark:text-gray-300 dark:hover:bg-white/[0.08]"
          >
            Cancel
          </button>
          <button
            onClick={() => void handleSubmit()}
            disabled={
              isSubmitting || (isBulkApartmentCreation &&
                (!isBulkUnitCountValid || hasIncompleteBulkApartmentUnits || hasDuplicateBulkApartmentUnits)) ||
              (isBulkAreaCreation && (invalidQuantity || Boolean(manualFloorsError) || batchFloors.length === 0)) ||
              (!isBulkApartmentCreation && selectedDefinition.requiresUnitType && !value.unitType) ||
              (selectedDefinition.requiresOrientation && !value.unitType) ||
              (selectedDefinition.requiresOrientation &&
                enableFacadeLevelBatch &&
                (facadeLevelOptions.length === 0 || selectedFacadeLevels.length === 0)) ||
              (selectedDefinition.requiresOrientation &&
                !enableFacadeLevelBatch &&
                !value.facadeLevel.trim()) ||
              (!!value.pendingElevationDrawing && !value.pendingElevationDrawing.name.trim()) ||
              (selectedDefinition.requiresFacadeType && !value.areaNumber) ||
              (selectedDefinition.requiresFacadeType &&
                customFacadeTypeEnabled &&
                !customFacadeType.trim()) ||
              (selectedDefinition.requiresCustomName && !value.customAreaName.trim())
            }
            className="flex-1 rounded-2xl bg-zinc-900 px-4 py-3 font-medium text-white transition hover:bg-black disabled:cursor-not-allowed disabled:opacity-50 dark:bg-white dark:text-gray-900 dark:hover:bg-gray-200"
          >
            {isSubmitting ? 'Adding…' : addLabel}
          </button>
        </div>
      </div>
    </div>
  );
}

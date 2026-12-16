// Rack presets and impulse responses in the catalog (src/catalog/db.ts version 3), and
// the per-output-device memory: the preset last used on each output, keyed by its sinkId
// (`state` rows `rack:device:<sinkId>`, '' = the system default output).

import type { CatalogDb, CatalogImpulseResponse, CatalogRackPreset } from '../../catalog/db';
import { readState, writeState } from '../../catalog/db';
import { normalizeRackPreset, type RackPreset } from './rackPreset';
import type { DecodedIr, PlanarIr } from './rackIr';

export const RACK_DEVICE_KEY_PREFIX = 'rack:device:';

export function rackDeviceKey(sinkId: string): string {
  return `${RACK_DEVICE_KEY_PREFIX}${sinkId || 'default'}`;
}

/** What an output device remembers. */
export interface DeviceRack {
  preset: RackPreset;
  /** The saved preset it was loaded from (for the picker), if any. */
  presetId: string | null;
}

export interface RackPresetEntry {
  id: string;
  name: string;
  preset: RackPreset;
  updatedAt: number;
}

export interface ImpulseResponseEntry {
  id: string;
  name: string;
  sampleRate: number;
  channels: number;
  frames: number;
  truncatedFrames: number;
  createdAt: number;
}

function newId(prefix: string): string {
  const uuid = globalThis.crypto?.randomUUID?.();
  return `${prefix}-${uuid ?? `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`}`;
}

export async function loadDeviceRack(db: CatalogDb, sinkId: string): Promise<DeviceRack | null> {
  const value = await readState<{ preset?: unknown; presetId?: unknown }>(db, rackDeviceKey(sinkId));
  if (!value || typeof value !== 'object') return null;
  return {
    preset: normalizeRackPreset(value.preset),
    presetId: typeof value.presetId === 'string' ? value.presetId : null,
  };
}

export async function saveDeviceRack(db: CatalogDb, sinkId: string, rack: DeviceRack): Promise<void> {
  await writeState(db, rackDeviceKey(sinkId), { preset: rack.preset, presetId: rack.presetId });
}

const toPresetEntry = (row: CatalogRackPreset): RackPresetEntry => ({
  id: row.id,
  name: row.name,
  preset: normalizeRackPreset(row.preset),
  updatedAt: row.updatedAt,
});

export async function listRackPresets(db: CatalogDb): Promise<RackPresetEntry[]> {
  const rows = await db.rackPresets.toArray();
  return rows.map(toPresetEntry).sort((a, b) => a.name.localeCompare(b.name));
}

/** Save under `name`; a preset with the same name is replaced. Returns its id. */
export async function saveRackPreset(db: CatalogDb, name: string, preset: RackPreset): Promise<string> {
  const trimmed = name.trim() || 'Preset';
  const now = Date.now();
  return db.transaction('rw', db.rackPresets, async () => {
    const existing = await db.rackPresets.where('name').equals(trimmed).first();
    const id = existing?.id ?? newId('rack');
    await db.rackPresets.put({
      id,
      name: trimmed,
      preset: normalizeRackPreset(preset),
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
    });
    return id;
  });
}

export async function getRackPreset(db: CatalogDb, id: string): Promise<RackPresetEntry | null> {
  const row = await db.rackPresets.get(id);
  return row ? toPresetEntry(row) : null;
}

export async function deleteRackPreset(db: CatalogDb, id: string): Promise<void> {
  await db.rackPresets.delete(id);
}

const toIrEntry = (row: CatalogImpulseResponse): ImpulseResponseEntry => ({
  id: row.id,
  name: row.name,
  sampleRate: row.sampleRate,
  channels: row.channels,
  frames: row.frames,
  truncatedFrames: row.truncatedFrames,
  createdAt: row.createdAt,
});

export async function listImpulseResponses(db: CatalogDb): Promise<ImpulseResponseEntry[]> {
  const rows = await db.impulseResponses.orderBy('createdAt').toArray();
  return rows.map(toIrEntry);
}

export async function saveImpulseResponse(db: CatalogDb, name: string, ir: DecodedIr): Promise<ImpulseResponseEntry> {
  const data = ir.data.slice().buffer;
  const row: CatalogImpulseResponse = {
    id: newId('ir'),
    name: name.trim() || 'Impulse response',
    sampleRate: ir.sampleRate,
    channels: ir.channels,
    frames: ir.frames,
    data,
    truncatedFrames: ir.truncatedFrames,
    createdAt: Date.now(),
  };
  await db.impulseResponses.put(row);
  return toIrEntry(row);
}

export async function getImpulseResponse(db: CatalogDb, id: string): Promise<(ImpulseResponseEntry & PlanarIr) | null> {
  const row = await db.impulseResponses.get(id);
  if (!row) return null;
  return { ...toIrEntry(row), data: new Float32Array(row.data) };
}

export async function deleteImpulseResponse(db: CatalogDb, id: string): Promise<void> {
  await db.impulseResponses.delete(id);
}

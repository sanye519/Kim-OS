import { agyDriver } from './agy.mjs';
import { kimiDriver } from './kimi.mjs';

const DRIVERS = new Map();
const ALIAS_TO_ID = new Map();

export function registerDriver(driver) {
  if (!driver?.id) throw new Error('CLI driver requires an id');
  DRIVERS.set(driver.id, driver);
  ALIAS_TO_ID.set(driver.id.toLowerCase(), driver.id);
  for (const alias of (driver.aliases || [])) {
    ALIAS_TO_ID.set(String(alias).toLowerCase(), driver.id);
  }
  return driver;
}

registerDriver(agyDriver);
registerDriver(kimiDriver);

export function listDrivers() {
  return [...DRIVERS.values()];
}

export function listDriverIds() {
  return [...DRIVERS.keys()];
}

export function normalizeDriverId(raw) {
  const key = String(raw || '').trim().toLowerCase();
  return ALIAS_TO_ID.get(key) || 'agy';
}

export function getDriver(raw) {
  return DRIVERS.get(normalizeDriverId(raw)) || agyDriver;
}

export function resolveDriverForModel(modelId) {
  const raw = String(modelId || '').trim();
  if (raw.startsWith('custom:')) return getDriver('kimi');
  return getDriver('agy');
}

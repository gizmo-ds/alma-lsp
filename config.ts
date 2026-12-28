import manifest from './manifest.json' with { type: 'json' };
import type { PluginConfig } from './types.ts';

export function readBoundedNumber(raw: unknown, fallback: number, min: number, max: number): number {
  if (raw === undefined || raw === null || raw === '') return fallback;
  const num = Number(raw);
  if (!Number.isFinite(num)) return fallback;
  return Math.max(min, Math.min(max, Math.floor(num)));
}

// Keep defaults and limits in the same schema Alma renders in Settings.
export function readConfig(settings?: { get(key: string, fallback: unknown): unknown }): PluginConfig {
  const values: Record<string, unknown> = {};
  const properties = manifest.contributes.configuration.properties satisfies Record<keyof PluginConfig, unknown>;
  for (const [key, spec] of Object.entries(properties)) {
    const fallback = spec.type === 'object' ? {} : spec.default;
    const value = settings?.get(key, fallback) ?? fallback;
    if ('minimum' in spec) {
      values[key] = readBoundedNumber(value, spec.default, spec.minimum, spec.maximum);
    } else if ('enum' in spec) {
      values[key] = typeof value === 'string' && spec.enum.includes(value) ? value : spec.default;
    } else if (spec.type === 'object') {
      values[key] = typeof value === 'object' && !Array.isArray(value) ? value : {};
    } else if (typeof value === typeof spec.default) {
      values[key] = typeof value === 'string' ? value.trim() : value;
    } else {
      values[key] = spec.default;
    }
  }
  return values as unknown as PluginConfig;
}

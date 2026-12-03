// Utility to aggregate sensor readings by timestamp
// Reads a map of sensor name -> array of readings and returns an array of rows where each row contains the timestamp and a value per sensor.

export type Reading = {
  id: string;
  value: number | string;
  recordedAt: string; // ISO string
  receivedAt?: string;
  externalId?: string;
};

export type AggregatedRow = {
  timestamp: string;
  // dynamic sensor fields, e.g. temperature: number | null
  [sensor: string]: number | string | null | undefined;
};

/**
 * Aggregate readings from multiple sensors into rows keyed by timestamp.
 * Missing sensor values for a timestamp are set to null.
 */
export function aggregateByTimestamp(
  readingsMap: Record<string, Reading[]>,
): AggregatedRow[] {
  const rowsMap = new Map<string, AggregatedRow>();

  for (const [sensor, readings] of Object.entries(readingsMap)) {
    for (const r of readings) {
      const ts = new Date(r.recordedAt).toISOString();
      let row = rowsMap.get(ts);
      if (!row) {
        row = { timestamp: ts } as AggregatedRow;
        rowsMap.set(ts, row);
      }
      // Ensure numeric values stay numeric when possible
      const val = typeof r.value === 'string' ? Number(r.value) : r.value;
      row[sensor] = isNaN(val as any) ? r.value : val;
    }
  }

  // Convert map to sorted array (ascending timestamp)
  const sorted = Array.from(rowsMap.values()).sort((a, b) =>
    a.timestamp.localeCompare(b.timestamp),
  );
  return sorted;
}

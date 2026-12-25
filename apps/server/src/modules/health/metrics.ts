/** What one scrape of `/metrics` reports: figures of this process only, never data of the club. */
export interface ProcessFigures {
  readonly uptimeSeconds: number;
  readonly residentMemoryBytes: number;
  readonly heapUsedBytes: number;
  readonly ready: boolean;
}

const gauge = (name: string, help: string, value: number): string =>
  `# HELP ${name} ${help}\n# TYPE ${name} gauge\n${name} ${value}\n`;

/** Prometheus text format. */
export function renderMetrics(figures: ProcessFigures): string {
  return [
    gauge('process_uptime_seconds', 'Time since the process started.', figures.uptimeSeconds),
    gauge(
      'process_resident_memory_bytes',
      'Resident memory of the process.',
      figures.residentMemoryBytes,
    ),
    gauge('nodejs_heap_used_bytes', 'Used JavaScript heap.', figures.heapUsedBytes),
    gauge('club_api_ready', '1 when /health/ready would answer 200.', figures.ready ? 1 : 0),
  ].join('');
}

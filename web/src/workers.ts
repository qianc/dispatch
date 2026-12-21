import { useQuery } from '@tanstack/react-query';
import { api } from './api.ts';
import type { WorkerRecord } from '../../src/shared/types.ts';

export type WorkerRow = WorkerRecord & { connected: boolean };

/** The default worker first, the rest in the server's order (DISP-311). */
export const defaultFirst = <W extends { id: number }>(workers: W[], defaultId: number | null | undefined) =>
  [...workers].sort((a, b) => Number(b.id === defaultId) - Number(a.id === defaultId));

type WorkerList = { workers: WorkerRow[]; default_worker_id: number };
// module-level: a stable select keeps its result between renders
const sorted = (d: WorkerList) => ({ ...d, workers: defaultFirst(d.workers, d.default_worker_id) });

export const useWorkers = () =>
  useQuery({
    queryKey: ['workers'],
    queryFn: () => api.get<WorkerList>('/workers'),
    select: sorted,
    staleTime: 15_000,
  });

export const workerName = (workers: WorkerRow[] | undefined, id: number | null | undefined) => workers?.find((w) => w.id === id)?.name ?? (id ? `#${id}` : 'default');

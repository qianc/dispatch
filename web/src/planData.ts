// A plan's data (DISP-317): reading it, and the owner's changes to it.
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { Plan } from '../../src/shared/types.ts';
import { api } from './api.ts';

export const usePlan = (id: number | undefined) => useQuery({ queryKey: ['plan', id], queryFn: () => api.get<Plan>(`/plan-records/${id}`), enabled: id !== undefined });
export const usePlans = (on = true) => useQuery({ queryKey: ['plans'], queryFn: () => api.get<Plan[]>('/plan-records'), enabled: on });

export interface PlanChange { path: string; body?: Record<string, unknown>; method?: 'post' | 'patch' | 'del' }

/** A change to the plan by the owner. It names the version on the screen; the answer is the plan as it is then. */
export function usePlanAction(plan: Plan, onDone?: (now: Plan) => void) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (a: PlanChange) => (a.method === 'del' ? api.del<Plan>(a.path) : api[a.method ?? 'post']<Plan>(a.path, { version: plan.version, ...a.body })),
    onSuccess: (p) => {
      qc.setQueryData(['plan', plan.id], p);
      void qc.invalidateQueries({ queryKey: ['plans'] });
      onDone?.(p);
    },
    // somebody else changed it: show what it says now
    onError: () => void qc.invalidateQueries({ queryKey: ['plan', plan.id] }),
  });
}

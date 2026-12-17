import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from '../lib/api';
import { OpenShift } from '../lib/types';

// Open spots (Staff fields with "Staff needed") the signed-in coach can pick up.
export function useOpenShifts() {
  return useQuery<{ spots: OpenShift[] }>({
    queryKey: ['my-open-shifts'],
    queryFn: () => api.get('/my/open-shifts'),
  });
}

export function useOpenShiftMutations() {
  const queryClient = useQueryClient();
  // A pick-up or leave changes both the open list and the coach's own shifts.
  // Also refetch on failure: "just taken" means the list was stale.
  const refresh = () => {
    queryClient.invalidateQueries({ queryKey: ['my-open-shifts'] });
    queryClient.invalidateQueries({ queryKey: ['my-shifts'] });
  };

  const claim = useMutation({
    mutationFn: (cellValueId: string) => api.post(`/my/open-shifts/${cellValueId}/claim`, {}),
    onSettled: refresh,
  });
  const leave = useMutation({
    mutationFn: (cellValueId: string) => api.post(`/my/open-shifts/${cellValueId}/leave`, {}),
    onSettled: refresh,
  });
  return { claim, leave };
}

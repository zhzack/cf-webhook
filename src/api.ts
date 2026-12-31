import { createApiClient } from '@b1uegrey/cf-client';

export const fetchApi = createApiClient({
  dispatchUnauthorized: true,
});

import {
  AxiosError,
  type AxiosResponse,
  type InternalAxiosRequestConfig,
} from 'axios';
import { describe, expect, it } from 'vitest';
import { initAppActions } from '../../actions/app.action';
import { initMonoriseStore } from '../../store/monorise.store';
import { initAxiosInterceptor, injectAxiosInterceptor } from '../api';

// A hook's `error` is what the interceptor stores for the request. It should
// carry the server's own code and message, as the RequestError `mutate()`
// resolves with does, not the HTTP status text and the whole body.

const failWith = async (status: number, statusText: string, data: unknown) => {
  const { monoriseStore } = initMonoriseStore();
  const appActions = initAppActions(monoriseStore);
  const axios = initAxiosInterceptor(monoriseStore, appActions);
  injectAxiosInterceptor(appActions, axios);
  axios.defaults.adapter = async (config: InternalAxiosRequestConfig) => {
    const response = {
      config,
      data,
      headers: {},
      status,
      statusText,
    } satisfies AxiosResponse;
    throw new AxiosError(
      'Request failed',
      'ERR_BAD_REQUEST',
      config,
      {},
      response,
    );
  };
  await axios
    .post('/core/entity/team', {}, { requestKey: 'entity/create/team' })
    .catch(() => undefined);
  return monoriseStore.getState().app.errorStack.get('entity/create/team');
};

describe('the error a hook reports', () => {
  it("carries the server's code, message and body", async () => {
    const body = {
      code: 'UNIQUE_VALUE_EXISTS',
      message: "Value 'kestrels' already exists for 'slug'",
    };
    expect(await failWith(409, 'Conflict', body)).toEqual({
      status: 409,
      code: 'UNIQUE_VALUE_EXISTS',
      message: "Value 'kestrels' already exists for 'slug'",
      data: body,
    });
  });

  it("carries the server's details, such as the field of a taken value", async () => {
    const body = {
      code: 'UNIQUE_VALUE_EXISTS',
      message: "slug 'kestrels' already exists",
      details: { field: 'slug' },
    };
    expect(await failWith(409, 'Conflict', body)).toEqual({
      status: 409,
      code: 'UNIQUE_VALUE_EXISTS',
      message: "slug 'kestrels' already exists",
      details: { field: 'slug' },
      data: body,
    });
  });

  it('has no details for a body without them', async () => {
    const error = await failWith(404, 'Not Found', { code: 'NOT_FOUND' });
    expect(error).not.toHaveProperty('details');
  });

  it('falls back to the status text for a body without them', async () => {
    expect(await failWith(502, 'Bad Gateway', { reason: 'upstream' })).toEqual({
      status: 502,
      code: 'Bad Gateway',
      message: 'Bad Gateway',
      data: { reason: 'upstream' },
    });
  });

  it('takes a text body as the message', async () => {
    expect(
      await failWith(400, 'Bad Request', 'limit must be a number'),
    ).toEqual({
      status: 400,
      code: 'Bad Request',
      message: 'limit must be a number',
      data: 'limit must be a number',
    });
  });
});

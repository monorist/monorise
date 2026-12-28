import request, { type AxiosRequestConfig, type AxiosResponse } from 'axios';

/**
 * What the server said of an error beyond its code and message, when it said
 * more. Core sends:
 * - for `UNIQUE_VALUE_EXISTS`, the `field` whose value another entity holds,
 *   and in a transaction the `operationIndex` of the operation that claimed it
 * - for `API_VALIDATION_ERROR`, zod's `formErrors` and `fieldErrors`
 */
export type RequestErrorDetails = {
  field?: string;
  operationIndex?: number;
  formErrors?: string[];
  fieldErrors?: Record<string, string[]>;
  [key: string]: unknown;
};

/**
 * The error a hook reports for its last request. When the server answered,
 * `code` and `message` are its own (e.g. `'UNIQUE_VALUE_EXISTS'`), or the
 * HTTP status text when its body has none, `details` are its own when it sent
 * them, and `data` is the whole body.
 */
export type ApplicationRequestError = {
  status: number;
  code: string;
  message: string;
  details?: RequestErrorDetails;
  data?: unknown;
};

/**
 * The error a failed request resolves with. When the server answered,
 * `status`, `code`, `details` and `data` come from its response, e.g. `409`,
 * `'UNIQUE_VALUE_EXISTS'` and `{ field: 'email' }`, so callers don't need to
 * read the HTTP client's error or parse the message.
 */
export type RequestError = Error & {
  originalError?: unknown;
  status?: number;
  code?: string;
  details?: RequestErrorDetails;
  data?: unknown;
};

type ExtractModalProps<T> = T extends React.ComponentType<infer P> ? P : void;

// Dynamically generate ModalProps
export type ModalProps<M> = {
  [K in keyof M]: ExtractModalProps<M[K]>;
};

// this axios instance is created for the sole purpose of typing
// why not using typeof initAxiosInterceptor?
// To break circular dependency

const axiosInstance = request.create();

function makeRequest<T = any, R = AxiosResponse<T, any>, D = any>(
  url: string,
  config: AxiosRequestConfig<D>,
  data?: D,
): Promise<R> {
  // axios types its result by whether R is its own default, which R never is here.
  return axiosInstance.request<T, R, D>({
    ...config,
    url,
    data,
  }) as Promise<R>;
}

const axios = {
  ...axiosInstance,
  post: <T = any, R = AxiosResponse<T, any>, D = any>(
    url: string,
    data: D,
    config: AxiosRequestConfig<D>,
  ): Promise<R> => makeRequest(url, { ...config, method: 'POST' }, data),
  put: <T = any, R = AxiosResponse<T, any>, D = any>(
    url: string,
    data: D,
    config: AxiosRequestConfig<D>,
  ): Promise<R> => makeRequest(url, { ...config, method: 'PUT' }, data),
  patch: <T = any, R = AxiosResponse<T, any>, D = any>(
    url: string,
    data: D,
    config: AxiosRequestConfig<D>,
  ): Promise<R> => makeRequest(url, { ...config, method: 'PATCH' }, data),
  delete: <T = any, R = AxiosResponse<T, any>, D = any>(
    url: string,
    config: AxiosRequestConfig<D>,
  ): Promise<R> => makeRequest(url, { ...config, method: 'DELETE' }),
  get: <T = any, R = AxiosResponse<T, any>, D = any>(
    url: string,
    config: AxiosRequestConfig<D>,
  ): Promise<R> => makeRequest(url, { ...config, method: 'GET' }),
};

export type AxiosInterceptor = typeof axios;

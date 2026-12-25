import request, { type AxiosRequestConfig, type AxiosResponse } from 'axios';

/**
 * The error a hook reports for its last request. When the server answered,
 * `code` and `message` are its own (e.g. `'UNIQUE_VALUE_EXISTS'`), or the
 * HTTP status text when its body has none, and `data` is the whole body.
 */
export type ApplicationRequestError = {
  status: number;
  code: string;
  message: string;
  data?: unknown;
};

/**
 * The error a failed request resolves with. When the server answered,
 * `status`, `code` and `data` come from its response, e.g. `409` and
 * `'UNIQUE_VALUE_EXISTS'`, so callers don't need to read the HTTP client's
 * error.
 */
export type RequestError = Error & {
  originalError?: unknown;
  status?: number;
  code?: string;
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

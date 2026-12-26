type ZodErrorLike = Error & {
  issues: { path: PropertyKey[]; code?: string; message: string }[];
};

/**
 * Whether an error is a zod one, from any version or copy of zod: an app's own
 * code can use another than Core's, so its class can't be compared. Nor can the
 * class's name, which a bundler changes; the instance's `name` stays.
 *
 * `$ZodError` is what `zod/v4-mini` and `zod/v4/core` name theirs. Also takes
 * one that went through JSON.
 */
export const isZodError = (error: unknown): error is ZodErrorLike => {
  const { name, issues } = (error ?? {}) as {
    name?: unknown;
    issues?: unknown;
  };
  return (name === 'ZodError' || name === '$ZodError') && Array.isArray(issues);
};

/** What zod 3's `error.flatten()` returns, which not every version has. */
export const flattenZodError = ({ issues }: Pick<ZodErrorLike, 'issues'>) => {
  const formErrors: string[] = [];
  // No prototype: a refused field can be called `constructor`.
  const fieldErrors: Record<string, string[]> = Object.create(null);
  for (const { path, message } of issues) {
    if (path.length === 0) {
      formErrors.push(message);
      continue;
    }
    const field = String(path[0]);
    fieldErrors[field] ??= [];
    fieldErrors[field].push(message);
  }
  return { formErrors, fieldErrors };
};

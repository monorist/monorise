type Schedule = `rate(${string})` | `cron(${string})` | `at(${string})`;

/**
 * A model's `schedule`, as EventBridge Scheduler takes it. Its public type is
 * `string`, since TypeScript widens one in models declared in their own module.
 */
export function modelSchedule(name: string, schedule: string): Schedule {
  if (!/^(rate|cron|at)\(.+\)$/.test(schedule)) {
    throw new Error(
      `Analytics model ${name} requires a schedule such as rate(1 day) or cron(0 1 * * ? *).`,
    );
  }
  return schedule as Schedule;
}

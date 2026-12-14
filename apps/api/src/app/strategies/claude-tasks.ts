// TaskCreate assigns the ID in its result. Publish only successful changes,
// keeping each request paired to its own tool result even for parallel calls.
type Step = { content: string; status: string };
type TaskChange = {
  name: string;
  subject?: string;
  status?: string;
  id?: string;
};

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object'
    ? (value as Record<string, unknown>)
    : {};
}

function taskID(id: unknown) {
  return typeof id === 'string' || typeof id === 'number'
    ? String(id)
    : undefined;
}

export class ClaudeTasks {
  private readonly pending = new Map<string, TaskChange>();
  private readonly steps = new Map<string, Step>();

  start(call: string, name: string, input: Record<string, unknown>) {
    if (!['TaskCreate', 'TaskUpdate', 'TaskList'].includes(name)) return;
    this.pending.set(call, {
      name,
      id: taskID(input.taskId),
      subject: typeof input.subject === 'string' ? input.subject : undefined,
      status: typeof input.status === 'string' ? input.status : undefined,
    });
  }

  finish(
    call: string,
    failed: boolean,
    result: unknown,
    text: unknown,
  ): Step[] | undefined {
    const change = this.pending.get(call);
    this.pending.delete(call);
    if (!change || failed) return;
    const data = record(result);
    if (change.name === 'TaskList') {
      if (!Array.isArray(data.tasks)) return;
      this.steps.clear();
      for (const raw of data.tasks) {
        const task = record(raw);
        const id = taskID(task.id);
        if (id && typeof task.subject === 'string') {
          this.steps.set(id, {
            content: task.subject,
            status: typeof task.status === 'string' ? task.status : 'pending',
          });
        }
      }
    } else {
      const task = record(data.task);
      const id =
        change.id ??
        taskID(task.id) ??
        (typeof text === 'string'
          ? /^Task #(\d+) created/.exec(text)?.[1]
          : undefined);
      if (!id) return;
      if (change.status === 'deleted') this.steps.delete(id);
      else {
        const prior = this.steps.get(id);
        const content = change.subject ?? prior?.content;
        if (!content) return;
        this.steps.set(id, {
          content,
          status: change.status ?? prior?.status ?? 'pending',
        });
      }
    }
    return [...this.steps.values()];
  }
}

const { runStartupTask } = require('../utils/startupTask');

const createLogger = () => ({
  info: jest.fn(),
  error: jest.fn()
});

describe('runStartupTask', () => {
  it('reports successful startup work and returns its value', async () => {
    const logger = createLogger();

    const result = await runStartupTask({
      name: 'SMS recovery',
      task: async () => 3,
      timeoutMs: 100,
      logger
    });

    expect(result).toMatchObject({ ok: true, value: 3 });
    expect(logger.info).toHaveBeenCalledWith('SMS recovery started', { timeoutMs: 100 });
    expect(logger.info).toHaveBeenCalledWith(
      'SMS recovery completed',
      expect.objectContaining({ elapsedMs: expect.any(Number) })
    );
    expect(logger.error).not.toHaveBeenCalled();
  });

  it('reports startup failures without rejecting the supervisor', async () => {
    const logger = createLogger();

    const result = await runStartupTask({
      name: 'SMS recovery',
      task: async () => {
        throw new Error('Mongo operation failed');
      },
      timeoutMs: 100,
      logger
    });

    expect(result.ok).toBe(false);
    expect(result.error.message).toBe('Mongo operation failed');
    expect(result.timedOut).toBe(false);
    expect(logger.error).toHaveBeenCalledWith(
      'SMS recovery failed',
      expect.objectContaining({
        error: 'Mongo operation failed',
        timedOut: false,
        timeoutMs: 100
      })
    );
  });

  it('times out a startup task and reports the timeout explicitly', async () => {
    const logger = createLogger();

    const result = await runStartupTask({
      name: 'SMS worker initialization',
      task: () => new Promise(() => {}),
      timeoutMs: 10,
      logger
    });

    expect(result.ok).toBe(false);
    expect(result.timedOut).toBe(true);
    expect(result.error.message).toBe('SMS worker initialization timed out after 10ms');
    expect(logger.error).toHaveBeenCalledWith(
      'SMS worker initialization failed',
      expect.objectContaining({
        error: 'SMS worker initialization timed out after 10ms',
        timedOut: true,
        timeoutMs: 10
      })
    );
  });

  it('rejects invalid task configuration before running the task', async () => {
    const logger = createLogger();
    const task = jest.fn();

    await expect(runStartupTask({
      name: 'SMS worker initialization',
      task,
      timeoutMs: 0,
      logger
    })).rejects.toThrow(/positive integer timeoutMs/);

    expect(task).not.toHaveBeenCalled();
  });
});

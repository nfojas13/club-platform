using Club.Contracts;
using Club.WindowsShared;
using Microsoft.Extensions.Logging;

namespace ClientShell.Service;

/// <summary>
/// Copies warnings and errors into the buffer that is sent to the server. Of an exception only its
/// type is kept: a message could repeat something that was sent or typed.
/// </summary>
internal sealed class HostLogProvider(HostLogBuffer buffer) : ILoggerProvider
{
    public ILogger CreateLogger(string categoryName) => new Writer(buffer);

    public void Dispose()
    {
    }

    private sealed class Writer(HostLogBuffer buffer) : ILogger
    {
        public IDisposable? BeginScope<TState>(TState state)
            where TState : notnull => null;

        public bool IsEnabled(LogLevel logLevel) => logLevel is >= LogLevel.Warning and < LogLevel.None;

        public void Log<TState>(
            LogLevel logLevel,
            EventId eventId,
            TState state,
            Exception? exception,
            Func<TState, Exception?, string> formatter)
        {
            if (!IsEnabled(logLevel))
            {
                return;
            }
            var text = formatter(state, null);
            buffer.Add(
                logLevel == LogLevel.Warning ? HostLogLevel.Warning : HostLogLevel.Error,
                exception is null ? text : $"{text} ({exception.GetType().Name})");
        }
    }
}

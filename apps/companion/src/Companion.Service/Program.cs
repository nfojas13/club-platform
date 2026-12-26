using Companion.Service;
using Microsoft.AspNetCore.Builder;
using Microsoft.Extensions.Hosting;
using Microsoft.Extensions.Logging;

WebApplication? app = null;
try
{
    app = CompanionApp.Create(args, AppContext.BaseDirectory);
    await CompanionApp.StartAsync(app);
    await app.WaitForShutdownAsync();
}
#pragma warning disable CA1031 // The last stop: log it as JSON and exit with a failure code.
catch (Exception error)
{
    // The application may not have been built, so this has its own logger. Disposing it writes the line out.
    using var factory = LoggerFactory.Create(CompanionApp.AddJsonLog);
    Log.CouldNotRun(factory.CreateLogger("Companion.Service"), error);
    Environment.ExitCode = 1;
}
#pragma warning restore CA1031
finally
{
    if (app is not null)
    {
        await app.DisposeAsync();
    }
}

internal static partial class Log
{
    [LoggerMessage(Level = LogLevel.Critical, Message = "The Companion could not run.")]
    public static partial void CouldNotRun(ILogger logger, Exception error);
}

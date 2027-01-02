using System.Runtime.InteropServices;
using System.Security.Principal;
using ClientShell.Core;
using ClientShell.Service;
using Club.WindowsShared;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Hosting;
using Microsoft.Extensions.Hosting.WindowsServices;
using Microsoft.Extensions.Logging;

#if DEBUG
const bool AllowDevelopment = true;
#else
const bool AllowDevelopment = false;
#endif

// For whoever makes the image (ADR 0026): a new recovery code, shown once, and the line to store in
// place of it. Nothing is started, stored or logged.
if (args is ["--make-recovery-code"])
{
    var code = RecoveryCodeHash.NewCode();
    Console.WriteLine($"RecoveryCode={code}");
    Console.WriteLine($"Recovery:CodeHash={RecoveryCodeHash.Create(code)}");
    return;
}

// Settings are read from next to the program, never from whatever folder it was started in.
var builder = Host.CreateApplicationBuilder(new HostApplicationBuilderSettings
{
    Args = args,
    ContentRootPath = AppContext.BaseDirectory,
});

builder.Logging.ClearProviders();
builder.Logging.AddJsonConsole(options =>
{
    options.UseUtcTimestamp = true;
    options.TimestampFormat = "yyyy-MM-dd'T'HH:mm:ss.fff'Z'";
});

// Does nothing when run from a console. Nothing here installs a service.
builder.Services.AddWindowsService(options => options.ServiceName = "ClubClientShell");

// Tells a stop asked for by Windows or the console from the service giving up by itself.
var stop = new StopRequest();
builder.Services.AddSingleton(stop);
if (WindowsServiceHelpers.IsWindowsService())
{
    builder.Services.AddSingleton<IHostLifetime, RequestedStopLifetime>();
}

// Warnings and errors also go to the server: a diskless PC keeps no log file.
var problems = new HostLogBuffer(TimeProvider.System);
builder.Services.AddSingleton(problems);
#pragma warning disable CA2000 // The logging system disposes its providers.
builder.Logging.AddProvider(new HostLogProvider(problems));
#pragma warning restore CA2000

builder.Services.AddSingleton(_ =>
{
    using var identity = WindowsIdentity.GetCurrent();
    return ServiceSettings.Read(builder.Configuration, identity.User!, AllowDevelopment);
});
builder.Services.AddSingleton<WindowSupervisionService>();
// Restart and shut down are real only in a Release build that runs as the installed service.
#if DEBUG
builder.Services.AddSingleton<IPowerControl, LoggedPowerControl>();
#else
if (WindowsServiceHelpers.IsWindowsService())
{
    builder.Services.AddSingleton<IPowerControl, WindowsPowerControl>();
}
else
{
    builder.Services.AddSingleton<IPowerControl, NotInstalledPowerControl>();
}
#endif
// One for the life of the process: see the class.
builder.Services.AddSingleton<ClientRuntime>();
builder.Services.AddSingleton<PipeCommandHandler>();
builder.Services.AddHostedService<PipeHostService>();
// After the pipe: on a stop the windows are closed while it still answers.
builder.Services.AddHostedService(services => services.GetRequiredService<WindowSupervisionService>());
builder.Services.AddHostedService<ServerStatusService>();
builder.Services.AddHostedService<DeviceConnectionService>();

using var host = builder.Build();
var logger = host.Services.GetRequiredService<ILoggerFactory>().CreateLogger("ClientShell.Service");
try
{
    await host.StartAsync();
    // Registered after the console's own handlers, so these run first.
    using var interrupt = PosixSignalRegistration.Create(PosixSignal.SIGINT, _ => stop.Set());
    using var quit = PosixSignalRegistration.Create(PosixSignal.SIGQUIT, _ => stop.Set());
    using var terminate = PosixSignalRegistration.Create(PosixSignal.SIGTERM, _ => stop.Set());
    await host.WaitForShutdownAsync();
    if (!stop.Requested)
    {
        logger.LogCritical("The service stopped by itself.");
        Environment.ExitCode = 1;
    }
}
#pragma warning disable CA1031 // The last stop: log it as JSON and exit with a failure code.
catch (Exception error)
{
    logger.LogCritical(error, "The service could not run.");
    Environment.ExitCode = 1;
}
#pragma warning restore CA1031

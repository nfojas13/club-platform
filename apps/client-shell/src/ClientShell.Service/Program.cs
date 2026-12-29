using System.Security.Principal;
using ClientShell.Service;
using Club.WindowsShared;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Hosting;
using Microsoft.Extensions.Logging;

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

// Warnings and errors also go to the server: a diskless PC keeps no log file.
var problems = new HostLogBuffer(TimeProvider.System);
builder.Services.AddSingleton(problems);
#pragma warning disable CA2000 // The logging system disposes its providers.
builder.Logging.AddProvider(new HostLogProvider(problems));
#pragma warning restore CA2000

builder.Services.AddSingleton(_ =>
{
    using var identity = WindowsIdentity.GetCurrent();
    return ServiceSettings.Read(builder.Configuration, identity.User!);
});
builder.Services.AddHostedService<PipeHostService>();
builder.Services.AddHostedService<ServerStatusService>();
builder.Services.AddHostedService<DeviceConnectionService>();

using var host = builder.Build();
var logger = host.Services.GetRequiredService<ILoggerFactory>().CreateLogger("ClientShell.Service");
try
{
    await host.StartAsync();
    await host.WaitForShutdownAsync();
}
#pragma warning disable CA1031 // The last stop: log it as JSON and exit with a failure code.
catch (Exception error)
{
    logger.LogCritical(error, "The service could not run.");
    Environment.ExitCode = 1;
}
#pragma warning restore CA1031

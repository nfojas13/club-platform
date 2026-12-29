using Microsoft.Extensions.Hosting;
using Microsoft.Extensions.Hosting.WindowsServices;
using Microsoft.Extensions.Logging;
using Microsoft.Extensions.Options;

namespace ClientShell.Service;

/// <summary>Set when Windows or the console asks the service to stop. Thread safe.</summary>
internal sealed class StopRequest
{
    private volatile bool _requested;

    public bool Requested => _requested;

    public void Set() => _requested = true;
}

/// <summary>The lifetime of an installed service, noting what the service control manager asks.</summary>
internal sealed class RequestedStopLifetime : WindowsServiceLifetime
{
    private readonly IHostApplicationLifetime _application;
    private readonly StopRequest _stop;

    public RequestedStopLifetime(
        IHostEnvironment environment,
        IHostApplicationLifetime application,
        ILoggerFactory loggers,
        IOptions<HostOptions> host,
        IOptions<WindowsServiceLifetimeOptions> options,
        StopRequest stop)
        : base(environment, application, loggers, host, options)
    {
        _application = application;
        _stop = stop;
    }

    protected override void OnStop()
    {
        Note();
        base.OnStop();
    }

    protected override void OnShutdown()
    {
        Note();
        base.OnShutdown();
    }

    // The base class also calls OnStop itself once the program has stopped for its own reasons. Only a
    // request that arrives before that is one from Windows.
    private void Note()
    {
        if (!_application.ApplicationStopping.IsCancellationRequested)
        {
            _stop.Set();
        }
    }
}

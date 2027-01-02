// The only file of the client that calls Windows directly. A guard test lists every function it
// imports, so adding one is a change that shows up in review.
using System.Collections;
using System.ComponentModel;
using System.Diagnostics;
using System.IO.Pipes;
using System.Runtime.InteropServices;
using System.Security.Claims;
using System.Security.Principal;

namespace ClientShell.Service;

/// <summary>A Windows handle that is closed when disposed.</summary>
internal sealed class KernelHandle : SafeHandle
{
    public KernelHandle()
        : base(0, ownsHandle: true)
    {
    }

    public KernelHandle(nint handle)
        : this() => SetHandle(handle);

    public override bool IsInvalid => handle is 0 or -1;

    protected override bool ReleaseHandle() => WindowsNative.CloseHandle(handle);
}

/// <summary>The sessions of this computer. Reading their users and starting in them needs LocalSystem.</summary>
internal sealed class WindowsSessions : ISessionSystem
{
    public IReadOnlyList<GuestSession> Sessions()
    {
        var sessions = new List<GuestSession>();
        foreach (var id in WindowsNative.SignedInSessionIds())
        {
            using var token = WindowsNative.UserToken(id);
            if (token is not null && Identify(id, token) is { } session)
            {
                sessions.Add(session);
            }
        }
        return sessions;
    }

    public IWindowProcess Start(int sessionId, SecurityIdentifier account, LaunchSpec spec)
    {
        using var token = WindowsNative.UserToken(sessionId);
        // Asked again: somebody else may have signed in since the sessions were listed.
        if (token is null || Identify(sessionId, token) is not { Administrator: false } session
            || !session.User.Equals(account))
        {
            throw new InvalidOperationException("The session no longer belongs to the window's account.");
        }
        return WindowsNative.Start(token, spec, WindowsNative.EnvironmentOf(token));
    }

    public IReadOnlyList<IWindowProcess> Running(int sessionId, string program) =>
        RunningPrograms.Find(sessionId, program);

    private static GuestSession? Identify(int id, KernelHandle token)
    {
        using var identity = new WindowsIdentity(token.DangerousGetHandle());
        // True only if the group is in force: a filtered token of an administrator says no.
        if (identity.User is not { } user)
        {
            return null;
        }
        // With UAC an administrator's processes hold the group only to be denied by it.
        var administrators = new SecurityIdentifier(WellKnownSidType.BuiltinAdministratorsSid, null).Value;
        return new GuestSession(
            id,
            user,
            new WindowsPrincipal(identity).IsInRole(WindowsBuiltInRole.Administrator),
            identity.Claims.Any(c => c.Type == ClaimTypes.DenyOnlySid && c.Value == administrators));
    }
}

/// <summary>Finds the processes of one program file in one session.</summary>
internal static class RunningPrograms
{
    public static IReadOnlyList<IWindowProcess> Find(int sessionId, string program)
    {
        var path = Path.GetFullPath(program);
        var found = new List<IWindowProcess>();
        foreach (var process in Process.GetProcessesByName(Path.GetFileNameWithoutExtension(path)))
        {
            try
            {
                // Held from here on: Windows gives the id to no other process before it is ended.
                _ = process.SafeHandle;
                if (process.SessionId == sessionId
                    && string.Equals(process.MainModule?.FileName, path, StringComparison.OrdinalIgnoreCase))
                {
                    found.Add(new Found(process));
                    continue;
                }
            }
            catch (Exception error) when (error is Win32Exception or InvalidOperationException)
            {
                // It ended meanwhile, or is not this caller's to look at.
            }
            process.Dispose();
        }
        return found;
    }

    private sealed class Found(Process process) : IWindowProcess
    {
        public int Id => process.Id;

        public bool HasExited => process.HasExited;

        public void Kill() => process.Kill();

        public void Dispose() => process.Dispose();
    }
}

internal static class WindowsNative
{
    private const int ActiveState = 0;
    private const int DisconnectedState = 4;
    private const int AccessDenied = 5;
    private const int PrivilegeNotHeld = 1314;
    private const uint NoWindow = 0x08000000;
    private const uint UnicodeEnvironment = 0x00000400;

    /// <summary>The sessions that can hold a signed-in user. Any account may ask this.</summary>
    public static IReadOnlyList<int> SignedInSessionIds()
    {
        if (!WTSEnumerateSessionsW(0, 0, 1, out var sessions, out var count))
        {
            throw LastError();
        }
        try
        {
            var ids = new List<int>();
            for (var i = 0; i < count; i++)
            {
                var session = Marshal.PtrToStructure<SessionInfo>(sessions + i * Marshal.SizeOf<SessionInfo>());
                if (session.State is ActiveState or DisconnectedState)
                {
                    ids.Add(session.Id);
                }
            }
            return ids;
        }
        finally
        {
            WTSFreeMemory(sessions);
        }
    }

    /// <returns>The token of the session's user, or null if nobody can be named for it.</returns>
    /// <exception cref="Win32Exception">This process is not LocalSystem.</exception>
    public static KernelHandle? UserToken(int sessionId)
    {
        if (WTSQueryUserToken(sessionId, out var token))
        {
            return token;
        }
        var error = Marshal.GetLastPInvokeError();
        token.Dispose();
        // Lacking the right would mean every session is missed, so it is reported. Anything else is
        // about this one session: nobody is signed in to it, or it just ended.
        return error is PrivilegeNotHeld or AccessDenied ? throw new Win32Exception(error) : null;
    }

    public static Dictionary<string, string> EnvironmentOf(KernelHandle token)
    {
        if (!CreateEnvironmentBlock(out var block, token, inherit: false))
        {
            throw LastError();
        }
        try
        {
            var variables = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
            var at = block;
            while (Marshal.PtrToStringUni(at) is { Length: > 0 } entry)
            {
                // A name may itself begin with "=": the current folder of a drive.
                var equals = entry.IndexOf('=', 1);
                if (equals > 0)
                {
                    variables[entry[..equals]] = entry[(equals + 1)..];
                }
                at += (entry.Length + 1) * sizeof(char);
            }
            return variables;
        }
        finally
        {
            DestroyEnvironmentBlock(block);
        }
    }

    /// <summary>The environment of this process, for starting with its own token.</summary>
    public static Dictionary<string, string> OwnEnvironment() => Environment.GetEnvironmentVariables()
        .Cast<DictionaryEntry>()
        .ToDictionary(e => (string)e.Key, e => (string)e.Value!, StringComparer.OrdinalIgnoreCase);

    /// <param name="token">Whose rights and session the process gets; null for those of this process.</param>
    /// <param name="spec">What to start.</param>
    /// <param name="accountEnvironment">The environment it starts from, before filtering.</param>
    public static IWindowProcess Start(
        KernelHandle? token,
        LaunchSpec spec,
        IReadOnlyDictionary<string, string> accountEnvironment)
    {
        var environment = ChildEnvironment.Block(ChildEnvironment.Build(accountEnvironment, spec.Variables));
        // Windows may write into the command line, so it is a buffer. The program is also named on
        // its own, so a path with spaces cannot be read as something else.
        var commandLine = $"\"{spec.Program}\" {spec.Arguments}\0".ToCharArray();
        var folder = Path.GetDirectoryName(spec.Program);
        var startup = new StartupInfo { Size = Marshal.SizeOf<StartupInfo>(), Desktop = @"winsta0\default" };
        const uint flags = UnicodeEnvironment | NoWindow;

        // No handles are inherited: the service's own must not reach the guest.
        ProcessInformation started;
        var created = token is null
            ? CreateProcessW(
                spec.Program, commandLine, 0, 0, false, flags, environment, folder, in startup, out started)
            : CreateProcessAsUserW(
                token, spec.Program, commandLine, 0, 0, false, flags, environment, folder, in startup, out started);
        if (!created)
        {
            throw LastError();
        }
        new KernelHandle(started.Thread).Dispose();
        return new StartedProcess(new KernelHandle(started.Process), started.ProcessId);
    }

#if !DEBUG
    /// <summary>
    /// Restarts this computer, or switches it off. Only <see cref="WindowsPowerControl"/> calls it.
    /// Both arguments are constants: this computer, and one of two flags.
    /// </summary>
    public static bool ShutDownComputer(bool restart) => WTSShutdownSystem(0, restart ? Reboot : PowerOff);

    private const uint Reboot = 0x00000004;
    private const uint PowerOff = 0x00000008;

    [DllImport("wtsapi32.dll", SetLastError = true, ExactSpelling = true)]
    [DefaultDllImportSearchPaths(DllImportSearchPath.System32)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool WTSShutdownSystem(nint server, uint flags);
#endif

    /// <returns>The process that opened the other end, as Windows recorded it, or null.</returns>
    public static int? ClientProcessId(PipeStream pipe) =>
        GetNamedPipeClientProcessId(pipe.SafePipeHandle, out var id) ? id : null;

    private static Win32Exception LastError() => new(Marshal.GetLastPInvokeError());

    private sealed class StartedProcess(KernelHandle handle, int id) : IWindowProcess
    {
        public int Id => id;

        public bool HasExited => WaitForSingleObject(handle, 0) == 0;

        public void Kill()
        {
            if (!TerminateProcess(handle, 1) && !HasExited)
            {
                throw LastError();
            }
        }

        public void Dispose() => handle.Dispose();
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct SessionInfo
    {
        public int Id;
        public nint Station;
        public int State;
    }

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    private struct StartupInfo
    {
        public int Size;
        public string? Reserved;
        public string? Desktop;
        public string? Title;
        public int X;
        public int Y;
        public int Width;
        public int Height;
        public int XChars;
        public int YChars;
        public int Fill;
        public int Flags;
        public short Show;
        public short ReservedBytes;
        public nint ReservedPointer;
        public nint Input;
        public nint Output;
        public nint Error;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct ProcessInformation
    {
        public nint Process;
        public nint Thread;
        public int ProcessId;
        public int ThreadId;
    }

    [DllImport("wtsapi32.dll", SetLastError = true, ExactSpelling = true)]
    [DefaultDllImportSearchPaths(DllImportSearchPath.System32)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool WTSEnumerateSessionsW(
        nint server, int reserved, int version, out nint sessions, out int count);

    [DllImport("wtsapi32.dll", ExactSpelling = true)]
    [DefaultDllImportSearchPaths(DllImportSearchPath.System32)]
    private static extern void WTSFreeMemory(nint memory);

    [DllImport("wtsapi32.dll", SetLastError = true, ExactSpelling = true)]
    [DefaultDllImportSearchPaths(DllImportSearchPath.System32)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool WTSQueryUserToken(int sessionId, out KernelHandle token);

    [DllImport("userenv.dll", SetLastError = true, ExactSpelling = true)]
    [DefaultDllImportSearchPaths(DllImportSearchPath.System32)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool CreateEnvironmentBlock(
        out nint block, KernelHandle token, [MarshalAs(UnmanagedType.Bool)] bool inherit);

    [DllImport("userenv.dll", ExactSpelling = true)]
    [DefaultDllImportSearchPaths(DllImportSearchPath.System32)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool DestroyEnvironmentBlock(nint block);

    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode, ExactSpelling = true)]
    [DefaultDllImportSearchPaths(DllImportSearchPath.System32)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool CreateProcessW(
        string application,
        [In, Out] char[] commandLine,
        nint processAttributes,
        nint threadAttributes,
        [MarshalAs(UnmanagedType.Bool)] bool inheritHandles,
        uint flags,
        [In] char[] environment,
        string? folder,
        in StartupInfo startup,
        out ProcessInformation information);

    [DllImport("advapi32.dll", SetLastError = true, CharSet = CharSet.Unicode, ExactSpelling = true)]
    [DefaultDllImportSearchPaths(DllImportSearchPath.System32)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool CreateProcessAsUserW(
        KernelHandle token,
        string application,
        [In, Out] char[] commandLine,
        nint processAttributes,
        nint threadAttributes,
        [MarshalAs(UnmanagedType.Bool)] bool inheritHandles,
        uint flags,
        [In] char[] environment,
        string? folder,
        in StartupInfo startup,
        out ProcessInformation information);

    [DllImport("kernel32.dll", SetLastError = true, ExactSpelling = true)]
    [DefaultDllImportSearchPaths(DllImportSearchPath.System32)]
    private static extern uint WaitForSingleObject(KernelHandle handle, uint milliseconds);

    [DllImport("kernel32.dll", SetLastError = true, ExactSpelling = true)]
    [DefaultDllImportSearchPaths(DllImportSearchPath.System32)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool TerminateProcess(KernelHandle process, uint exitCode);

    [DllImport("kernel32.dll", SetLastError = true, ExactSpelling = true)]
    [DefaultDllImportSearchPaths(DllImportSearchPath.System32)]
    [return: MarshalAs(UnmanagedType.Bool)]
    internal static extern bool CloseHandle(nint handle);

    [DllImport("kernel32.dll", SetLastError = true, ExactSpelling = true)]
    [DefaultDllImportSearchPaths(DllImportSearchPath.System32)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool GetNamedPipeClientProcessId(SafeHandle pipe, out int processId);
}

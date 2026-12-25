using System;
using System.Collections;
using System.Collections.Generic;
using System.ComponentModel;
using System.Diagnostics;
using System.IO;
using System.IO.Pipes;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Text;
using System.Threading;

[assembly: AssemblyTitle("Aether Windows OS Sandbox Runner")]
[assembly: AssemblyDescription("AppContainer and Low-IL process sandbox helper for Aether")]
[assembly: AssemblyCompany("Aether")]
[assembly: AssemblyProduct("Aether")]
[assembly: AssemblyVersion("2.0.0.0")]
[assembly: AssemblyFileVersion("2.0.0.0")]

internal static class Program
{
    private const int PROTOCOL_VERSION_1 = 1;
    private const int PROTOCOL_VERSION_2 = 2;
    private const int DEFAULT_MAX_PROCESSES = 64;
    private const int MAX_ALLOWED_PROCESSES = 1024;

    // Infrastructure exit codes (70-75), distinct from normal child exit codes.
    private const int EXIT_INVALID_ARGS = 70;
    private const int EXIT_TOKEN_ERROR = 71;
    private const int EXIT_JOB_ERROR = 72;
    private const int EXIT_LAUNCH_ERROR = 73;
    private const int EXIT_WAIT_ERROR = 74;
    private const int EXIT_APPCONTAINER_ERROR = 75;

    private const string LOW_INTEGRITY_SID = "S-1-16-4096";
    private const string LOW_INTEGRITY_DIR_SDDL = "S:(ML;OICI;NW;;;LW)";
    private const string ALL_APP_PACKAGES_SID = "S-1-15-2-1";

    // Well-known AppContainer network capability SIDs
    private const string CAP_INTERNET_CLIENT = "S-1-15-3-1";
    private const string CAP_INTERNET_CLIENT_SERVER = "S-1-15-3-2";
    private const string CAP_PRIVATE_NETWORK_CLIENT_SERVER = "S-1-15-3-3";

    private const uint TOKEN_ASSIGN_PRIMARY = 0x0001;
    private const uint TOKEN_DUPLICATE = 0x0002;
    private const uint TOKEN_QUERY = 0x0008;
    private const uint TOKEN_ADJUST_DEFAULT = 0x0080;

    private const uint DISABLE_MAX_PRIVILEGE = 0x00000001;
    private const uint LUA_TOKEN = 0x00000004;

    private const int TokenUser = 1;
    private const int TokenOwner = 4;
    private const int TokenDefaultDacl = 6;
    private const int TokenIntegrityLevel = 25;
    private const uint SE_GROUP_ENABLED = 0x00000004;
    private const uint SE_GROUP_INTEGRITY = 0x00000020;

    private const int JobObjectBasicAccountingInformation = 1;
    private const int JobObjectBasicUIRestrictions = 4;
    private const int JobObjectExtendedLimitInformation = 9;
    private const uint WAIT_OBJECT_0 = 0x00000000;
    private const uint WAIT_TIMEOUT = 0x00000102;
    private const int DEFAULT_CPU_SPIN_POLL_MS = 5000;
    private const int DEFAULT_CPU_SPIN_WINDOWS = 6;

    private const uint JOB_OBJECT_LIMIT_ACTIVE_PROCESS = 0x00000008;
    private const uint JOB_OBJECT_LIMIT_JOB_MEMORY = 0x00000200;
    private const uint JOB_OBJECT_LIMIT_DIE_ON_UNHANDLED_EXCEPTION = 0x00000400;
    private const uint JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE = 0x00002000;

    private const uint JOB_OBJECT_UILIMIT_ALL = 0x000000FF;

    private const uint CREATE_SUSPENDED = 0x00000004;
    private const uint CREATE_UNICODE_ENVIRONMENT = 0x00000400;
    private const uint CREATE_BREAKAWAY_FROM_JOB = 0x01000000;
    private const uint CREATE_NO_WINDOW = 0x08000000;
    private const uint EXTENDED_STARTUPINFO_PRESENT = 0x00080000;

    private const uint STARTF_USESTDHANDLES = 0x00000100;
    private const int STD_INPUT_HANDLE = -10;
    private const int STD_OUTPUT_HANDLE = -11;
    private const int STD_ERROR_HANDLE = -12;

    private const uint GENERIC_READ = 0x80000000;
    private const uint GENERIC_WRITE = 0x40000000;
    private const uint FILE_SHARE_READ = 0x00000001;
    private const uint FILE_SHARE_WRITE = 0x00000002;
    private const uint OPEN_EXISTING = 3;
    private const uint FILE_ATTRIBUTE_NORMAL = 0x00000080;

    private const uint DUPLICATE_SAME_ACCESS = 0x00000002;
    private const uint INFINITE = 0xFFFFFFFF;
    private const uint ERROR_ACCESS_DENIED = 5;

    private const uint SDDL_REVISION_1 = 1;
    private const uint SE_FILE_OBJECT = 1;
    private const uint DACL_SECURITY_INFORMATION = 0x00000004;
    private const uint LABEL_SECURITY_INFORMATION = 0x00000010;
    private const uint UNPROTECTED_DACL_SECURITY_INFORMATION = 0x20000000;
    private const uint PROTECTED_DACL_SECURITY_INFORMATION = 0x80000000;

    // Access masks for AppContainer filesystem ACL grants
    private const uint FILE_READ_ATTRIBUTES = 0x00000080;
    private const uint FILE_TRAVERSE = 0x00000020;
    private const uint FILE_ANCESTOR_STAT_MASK = FILE_READ_ATTRIBUTES | FILE_TRAVERSE; // non-inherited stat-only for git safe_create_leading_directories
    private const uint FILE_GENERIC_READ = 0x00120089;
    private const uint FILE_GENERIC_EXECUTE = 0x001200A0;
    private const uint FILE_ALL_ACCESS = 0x001F01FF;
    private const uint FILE_WRITE_DENY_MASK = 0x000D0156; // FILE_WRITE_DATA|APPEND_DATA|WRITE_EA|DELETE_CHILD|WRITE_ATTRIBUTES|DELETE|WRITE_DAC|WRITE_OWNER
    private const uint PIPE_RW_ACCESS = 0x0012019F;       // Read + Write + Synchronize for named pipe

    // EXPLICIT_ACCESS / TRUSTEE constants
    private const int GRANT_ACCESS = 1;
    private const int DENY_ACCESS = 3;
    private const int REVOKE_ACCESS = 4;
    private const uint OBJECT_INHERIT_ACE = 0x1;
    private const uint CONTAINER_INHERIT_ACE = 0x2;
    private const uint SUB_CONTAINERS_AND_OBJECTS_INHERIT = OBJECT_INHERIT_ACE | CONTAINER_INHERIT_ACE;
    private const uint NO_INHERITANCE = 0x0;
    private const int NO_MULTIPLE_TRUSTEE = 0;
    private const int TRUSTEE_IS_SID = 0;
    private const int TRUSTEE_IS_UNKNOWN = 0;

    private const byte INHERIT_ONLY_ACE = 0x08;
    private const ushort SE_DACL_PROTECTED = 0x1000;
    private const byte ACCESS_ALLOWED_ACE_TYPE = 0;
    private const byte ACCESS_DENIED_ACE_TYPE = 1;

    private const int HRESULT_ERROR_ALREADY_EXISTS = unchecked((int)0x800700B7);

    private static readonly IntPtr INVALID_HANDLE_VALUE = new IntPtr(-1);
    private static readonly IntPtr PROC_THREAD_ATTRIBUTE_HANDLE_LIST = new IntPtr(0x00020002);
    private static readonly IntPtr PROC_THREAD_ATTRIBUTE_SECURITY_CAPABILITIES = new IntPtr(0x00020009);
    private static readonly IntPtr PROC_THREAD_ATTRIBUTE_PSEUDOCONSOLE = new IntPtr(0x00020016);
    private const uint HANDLE_FLAG_INHERIT = 0x00000001;

    private sealed class RunnerOptions
    {
        public int ProtocolVersion = PROTOCOL_VERSION_1;
        public string Backend = "auto"; // auto | low-il | appcontainer
        public string Mode = "read-only"; // read-only | restricted | workspace-write
        public string FsMode; // optional v2 override: read-only | workspace-write
        public string NetworkMode; // optional v2 override: none | proxy-only | full
        public string ProfileName; // optional reusable AppContainer profile name
        public bool CleanupAcls = false;
        public string Cwd;
        public string StdinMode = "null";
        public string ControlChannel;
        public string SandboxTempDir;
        public int MaxProcesses = DEFAULT_MAX_PROCESSES;
        public int MaxMemoryMb = 0;
        public bool SelfTest = false;
        public bool VerbatimArgs = false;
        public bool Pty = false;
        public short PtyCols = 120;
        public short PtyRows = 30;
        public int CpuSpinPollMs = DEFAULT_CPU_SPIN_POLL_MS;
        public int CpuSpinWindows = DEFAULT_CPU_SPIN_WINDOWS;
        public string Cmd;
        public readonly List<string> Args = new List<string>();
        public readonly List<string> AllowRoPaths = new List<string>();
        public readonly List<string> AllowRwPaths = new List<string>();
        public readonly List<string> AllowPipePaths = new List<string>();

        public string EffectiveFsMode()
        {
            if (!string.IsNullOrEmpty(FsMode)) return FsMode;
            if (Mode == "workspace-write") return "workspace-write";
            return "read-only";
        }

        public string EffectiveNetworkMode()
        {
            if (!string.IsNullOrEmpty(NetworkMode)) return NetworkMode;
            return ProtocolVersion >= PROTOCOL_VERSION_2 ? "none" : "full";
        }

        public bool UseAppContainer()
        {
            if (Backend == "low-il") return false;
            if (Backend == "appcontainer") return true;
            // auto: v2 defaults to AppContainer; v1 defaults to Low IL for backwards compatibility.
            return ProtocolVersion >= PROTOCOL_VERSION_2
                || Mode == "workspace-write"
                || EffectiveFsMode() == "workspace-write"
                || EffectiveNetworkMode() != "full";
        }
    }

    private sealed class GrantedAclRecord
    {
        public string Path;
        public bool IsPipe;
        public bool RestoreUnprotectedDacl;
        public bool NonInheritedOnly;
    }

    private sealed class ControlPipeSession : IDisposable
    {
        private readonly NamedPipeClientStream _pipe;
        private readonly StreamWriter _writer;
        private readonly StreamReader _reader;

        private ControlPipeSession(NamedPipeClientStream pipe)
        {
            _pipe = pipe;
            var utf8NoBom = new UTF8Encoding(false);
            _writer = new StreamWriter(_pipe, utf8NoBom);
            _writer.AutoFlush = true;
            _reader = new StreamReader(_pipe, utf8NoBom);
        }

        public static ControlPipeSession TryConnect(string channelName)
        {
            if (string.IsNullOrEmpty(channelName)) return null;
            string pipeName = channelName;
            const string prefix = "\\\\.\\pipe\\";
            if (pipeName.StartsWith(prefix, StringComparison.OrdinalIgnoreCase))
            {
                pipeName = pipeName.Substring(prefix.Length);
            }
            var pipe = new NamedPipeClientStream(".", pipeName, PipeDirection.InOut, PipeOptions.Asynchronous);
            pipe.Connect(5000);
            return new ControlPipeSession(pipe);
        }

        public void WriteLine(string jsonLine)
        {
            try
            {
                _writer.WriteLine(jsonLine);
                _writer.Flush();
            }
            catch
            {
                // Ignore broken control pipe writes on shutdown.
            }
        }

        public void StartTerminateListener(IntPtr jobHandle, ManualResetEvent stopSignal, ConPtySession ptySession)
        {
            var thread = new Thread(delegate()
            {
                try
                {
                    while (!stopSignal.WaitOne(0))
                    {
                        string line = _reader.ReadLine();
                        if (line == null) break;
                        if (line.IndexOf("\"terminate\"", StringComparison.OrdinalIgnoreCase) >= 0)
                        {
                            TerminateJobObject(jobHandle, 1);
                            break;
                        }
                        if (ptySession != null && line.IndexOf("\"resize\"", StringComparison.OrdinalIgnoreCase) >= 0)
                        {
                            short cols;
                            short rows;
                            if (TryParseResizeFrame(line, out cols, out rows))
                            {
                                ptySession.Resize(cols, rows);
                            }
                        }
                    }
                }
                catch
                {
                    // Pipe closed or parent exited.
                }
            });
            thread.IsBackground = true;
            thread.Start();
        }

        private static bool TryParseResizeFrame(string line, out short cols, out short rows)
        {
            cols = 0;
            rows = 0;
            int c;
            int r;
            if (!TryExtractJsonInt(line, "cols", out c) || !TryExtractJsonInt(line, "rows", out r))
            {
                return false;
            }
            if (c < 20) c = 20;
            if (c > 500) c = 500;
            if (r < 5) r = 5;
            if (r > 200) r = 200;
            cols = (short)c;
            rows = (short)r;
            return true;
        }

        private static bool TryExtractJsonInt(string json, string key, out int value)
        {
            value = 0;
            string token = "\"" + key + "\"";
            int idx = json.IndexOf(token, StringComparison.OrdinalIgnoreCase);
            if (idx < 0) return false;
            int colon = json.IndexOf(':', idx + token.Length);
            if (colon < 0) return false;
            int pos = colon + 1;
            while (pos < json.Length && (json[pos] == ' ' || json[pos] == '\t')) pos++;
            int start = pos;
            while (pos < json.Length && char.IsDigit(json[pos])) pos++;
            if (pos <= start) return false;
            return int.TryParse(json.Substring(start, pos - start), out value);
        }

        public void Dispose()
        {
            try { _writer.Dispose(); } catch { }
            try { _reader.Dispose(); } catch { }
            try { _pipe.Dispose(); } catch { }
        }
    }

    private sealed class ConPtySession : IDisposable
    {
        private IntPtr _hPC = IntPtr.Zero;
        private IntPtr _ptyInWrite = IntPtr.Zero;
        private IntPtr _ptyOutRead = IntPtr.Zero;
        private Thread _stdoutBridgeThread;
        private Thread _stdinBridgeThread;
        private int _closed;

        public IntPtr Handle { get { return _hPC; } }

        private ConPtySession(IntPtr hPC, IntPtr ptyInWrite, IntPtr ptyOutRead)
        {
            _hPC = hPC;
            _ptyInWrite = ptyInWrite;
            _ptyOutRead = ptyOutRead;
        }

        public static bool TryCreate(
            short cols,
            short rows,
            bool forwardStdin,
            out ConPtySession session,
            out int win32Error,
            out string message)
        {
            session = null;
            win32Error = 0;
            message = null;

            IntPtr ptyInRead = IntPtr.Zero;
            IntPtr ptyInWrite = IntPtr.Zero;
            IntPtr ptyOutRead = IntPtr.Zero;
            IntPtr ptyOutWrite = IntPtr.Zero;
            IntPtr hPC = IntPtr.Zero;

            try
            {
                if (!CreatePipe(out ptyInRead, out ptyInWrite, IntPtr.Zero, 0))
                {
                    win32Error = Marshal.GetLastWin32Error();
                    message = "CreatePipe(ptyIn) failed: " + new Win32Exception(win32Error).Message;
                    return false;
                }
                if (!CreatePipe(out ptyOutRead, out ptyOutWrite, IntPtr.Zero, 0))
                {
                    win32Error = Marshal.GetLastWin32Error();
                    message = "CreatePipe(ptyOut) failed: " + new Win32Exception(win32Error).Message;
                    return false;
                }

                // Ensure the runner-side pipe ends are never accidentally inherited.
                SetHandleInformation(ptyInWrite, HANDLE_FLAG_INHERIT, 0);
                SetHandleInformation(ptyOutRead, HANDLE_FLAG_INHERIT, 0);

                var size = new COORD { X = cols, Y = rows };
                int hr = CreatePseudoConsole(size, ptyInRead, ptyOutWrite, 0, out hPC);
                if (hr != 0 || hPC == IntPtr.Zero)
                {
                    win32Error = hr;
                    message = "CreatePseudoConsole failed (HRESULT=0x" + hr.ToString("X8") + ")";
                    return false;
                }

                // ConPTY duplicated the input-read and output-write handles internally;
                // close our local copies so EOF propagates cleanly on shutdown.
                SafeCloseHandle(ref ptyInRead);
                SafeCloseHandle(ref ptyOutWrite);

                var created = new ConPtySession(hPC, ptyInWrite, ptyOutRead);
                hPC = IntPtr.Zero;
                ptyInWrite = IntPtr.Zero;
                ptyOutRead = IntPtr.Zero;
                created.StartBridges(forwardStdin);
                session = created;
                return true;
            }
            catch (EntryPointNotFoundException ex)
            {
                win32Error = 127;
                message = "ConPTY API is unavailable on this Windows version: " + ex.Message;
                return false;
            }
            finally
            {
                SafeCloseHandle(ref ptyInRead);
                SafeCloseHandle(ref ptyInWrite);
                SafeCloseHandle(ref ptyOutRead);
                SafeCloseHandle(ref ptyOutWrite);
                if (hPC != IntPtr.Zero)
                {
                    try { ClosePseudoConsole(hPC); } catch { }
                }
            }
        }

        private void StartBridges(bool forwardStdin)
        {
            IntPtr outHandle = _ptyOutRead;
            _stdoutBridgeThread = new Thread(delegate()
            {
                try
                {
                    using (var safeOut = new Microsoft.Win32.SafeHandles.SafeFileHandle(outHandle, false))
                    using (var reader = new FileStream(safeOut, FileAccess.Read, 4096, false))
                    using (var stdout = Console.OpenStandardOutput())
                    {
                        byte[] buf = new byte[4096];
                        int read;
                        while ((read = reader.Read(buf, 0, buf.Length)) > 0)
                        {
                            stdout.Write(buf, 0, read);
                            stdout.Flush();
                        }
                    }
                }
                catch
                {
                    // Pipe closed during shutdown.
                }
            });
            _stdoutBridgeThread.IsBackground = true;
            _stdoutBridgeThread.Start();

            if (forwardStdin)
            {
                IntPtr inHandle = _ptyInWrite;
                _stdinBridgeThread = new Thread(delegate()
                {
                    try
                    {
                        using (var safeIn = new Microsoft.Win32.SafeHandles.SafeFileHandle(inHandle, false))
                        using (var writer = new FileStream(safeIn, FileAccess.Write, 4096, false))
                        using (var stdin = Console.OpenStandardInput())
                        {
                            byte[] buf = new byte[4096];
                            int read;
                            while ((read = stdin.Read(buf, 0, buf.Length)) > 0)
                            {
                                writer.Write(buf, 0, read);
                                writer.Flush();
                            }
                        }
                    }
                    catch
                    {
                        // Stdin or ConPTY input closed.
                    }
                });
                _stdinBridgeThread.IsBackground = true;
                _stdinBridgeThread.Start();
            }
        }

        public void Resize(short cols, short rows)
        {
            IntPtr h = _hPC;
            if (h == IntPtr.Zero || Interlocked.CompareExchange(ref _closed, 0, 0) != 0) return;
            try
            {
                var size = new COORD { X = cols, Y = rows };
                ResizePseudoConsole(h, size);
            }
            catch
            {
                // Ignore resize race on shutdown.
            }
        }

        public void CloseAndDrainOutput()
        {
            if (Interlocked.Exchange(ref _closed, 1) != 0) return;
            IntPtr h = _hPC;
            _hPC = IntPtr.Zero;
            if (h != IntPtr.Zero)
            {
                try { ClosePseudoConsole(h); } catch { }
            }
            if (_stdoutBridgeThread != null && _stdoutBridgeThread.IsAlive)
            {
                try { _stdoutBridgeThread.Join(2000); } catch { }
            }
            SafeCloseHandle(ref _ptyInWrite);
            SafeCloseHandle(ref _ptyOutRead);
        }

        public void Dispose()
        {
            CloseAndDrainOutput();
        }
    }

    private static int Main(string[] args)
    {
        RunnerOptions options;
        string parseError;
        if (!TryParseArgs(args, out options, out parseError))
        {
            Console.Error.WriteLine("[aether-sandbox-runner] invalid arguments: " + parseError);
            return EXIT_INVALID_ARGS;
        }

        if (options.SelfTest)
        {
            return RunSelfTest(options);
        }

        if (string.IsNullOrEmpty(options.Cmd))
        {
            Console.Error.WriteLine("[aether-sandbox-runner] --cmd is required unless --self-test is specified");
            return EXIT_INVALID_ARGS;
        }

        if (options.UseAppContainer())
        {
            return RunAppContainerCommand(options);
        }
        return RunLowIlCommand(options);
    }

    private static bool TryParseArgs(string[] args, out RunnerOptions options, out string error)
    {
        options = new RunnerOptions();
        error = null;

        for (int i = 0; i < args.Length; i++)
        {
            string flag = args[i];
            if (flag == "--self-test")
            {
                options.SelfTest = true;
                continue;
            }
            if (flag == "--verbatim-args")
            {
                options.VerbatimArgs = true;
                continue;
            }
            if (flag == "--cleanup-acls")
            {
                options.CleanupAcls = true;
                continue;
            }
            if (flag == "--pty")
            {
                options.Pty = true;
                continue;
            }

            if (i + 1 >= args.Length)
            {
                error = "missing value for " + flag;
                return false;
            }

            string value = args[++i];
            switch (flag)
            {
                case "--protocol-version":
                    int version;
                    if (!int.TryParse(value, out version) || (version != PROTOCOL_VERSION_1 && version != PROTOCOL_VERSION_2))
                    {
                        error = "unsupported protocol version: " + value;
                        return false;
                    }
                    options.ProtocolVersion = version;
                    break;
                case "--backend":
                    if (value != "auto" && value != "low-il" && value != "appcontainer")
                    {
                        error = "unsupported backend: " + value;
                        return false;
                    }
                    options.Backend = value;
                    break;
                case "--mode":
                    if (value != "read-only" && value != "restricted" && value != "workspace-write")
                    {
                        error = "unsupported mode: " + value;
                        return false;
                    }
                    options.Mode = value;
                    break;
                case "--fs-mode":
                    if (value != "read-only" && value != "workspace-write")
                    {
                        error = "unsupported fs-mode: " + value;
                        return false;
                    }
                    options.FsMode = value;
                    break;
                case "--network-mode":
                    if (value != "none" && value != "proxy-only" && value != "full")
                    {
                        error = "unsupported network-mode: " + value;
                        return false;
                    }
                    options.NetworkMode = value;
                    break;
                case "--profile-name":
                    if (string.IsNullOrEmpty(value) || value.Length > 64)
                    {
                        error = "invalid --profile-name (expected 1..64 chars): " + value;
                        return false;
                    }
                    options.ProfileName = value;
                    break;
                case "--allow-ro":
                    if (!string.IsNullOrEmpty(value)) options.AllowRoPaths.Add(value);
                    break;
                case "--allow-rw":
                    if (!string.IsNullOrEmpty(value)) options.AllowRwPaths.Add(value);
                    break;
                case "--allow-pipe":
                    if (!string.IsNullOrEmpty(value)) options.AllowPipePaths.Add(value);
                    break;
                case "--cwd":
                    options.Cwd = value;
                    break;
                case "--stdin-mode":
                    if (value != "null" && value != "pipe")
                    {
                        error = "unsupported stdin-mode: " + value;
                        return false;
                    }
                    options.StdinMode = value;
                    break;
                case "--control-channel":
                    options.ControlChannel = value;
                    break;
                case "--sandbox-temp-dir":
                    options.SandboxTempDir = value;
                    break;
                case "--max-processes":
                    int maxProcs;
                    if (!int.TryParse(value, out maxProcs) || maxProcs < 1 || maxProcs > MAX_ALLOWED_PROCESSES)
                    {
                        error = "invalid --max-processes (expected 1.." + MAX_ALLOWED_PROCESSES + "): " + value;
                        return false;
                    }
                    options.MaxProcesses = maxProcs;
                    break;
                case "--max-memory-mb":
                    int maxMem;
                    if (!int.TryParse(value, out maxMem) || maxMem < 0)
                    {
                        error = "invalid --max-memory-mb: " + value;
                        return false;
                    }
                    options.MaxMemoryMb = maxMem;
                    break;
                case "--cpu-spin-poll-ms":
                    int spinPoll;
                    if (!int.TryParse(value, out spinPoll) || (spinPoll != 0 && (spinPoll < 100 || spinPoll > 60000)))
                    {
                        error = "invalid --cpu-spin-poll-ms (expected 0 or 100..60000): " + value;
                        return false;
                    }
                    options.CpuSpinPollMs = spinPoll;
                    break;
                case "--cpu-spin-windows":
                    int spinWindows;
                    if (!int.TryParse(value, out spinWindows) || spinWindows < 0 || spinWindows > 120)
                    {
                        error = "invalid --cpu-spin-windows (expected 0..120): " + value;
                        return false;
                    }
                    options.CpuSpinWindows = spinWindows;
                    break;
                case "--cols":
                    int colsVal;
                    if (!int.TryParse(value, out colsVal) || colsVal < 20 || colsVal > 500)
                    {
                        error = "invalid --cols (expected 20..500): " + value;
                        return false;
                    }
                    options.PtyCols = (short)colsVal;
                    break;
                case "--rows":
                    int rowsVal;
                    if (!int.TryParse(value, out rowsVal) || rowsVal < 5 || rowsVal > 200)
                    {
                        error = "invalid --rows (expected 5..200): " + value;
                        return false;
                    }
                    options.PtyRows = (short)rowsVal;
                    break;
                case "--cmd":
                    options.Cmd = value;
                    break;
                case "--arg":
                    options.Args.Add(value);
                    break;
                default:
                    error = "unknown flag: " + flag;
                    return false;
            }
        }

        return true;
    }

    private static int RunSelfTest(RunnerOptions options)
    {
        IntPtr restrictedToken = IntPtr.Zero;
        IntPtr jobHandle = IntPtr.Zero;
        IntPtr appContainerSid = IntPtr.Zero;
        string selfTestProfile = null;
        try
        {
            string actualIntegritySid;
            int tokenErr;
            string tokenMsg;
            if (!TryCreateLowIntegrityRestrictedToken(out restrictedToken, out actualIntegritySid, out tokenErr, out tokenMsg))
            {
                Console.Error.WriteLine("[aether-sandbox-runner] self-test token failed (" + tokenErr + "): " + tokenMsg);
                return EXIT_TOKEN_ERROR;
            }

            if (!string.Equals(actualIntegritySid, LOW_INTEGRITY_SID, StringComparison.OrdinalIgnoreCase))
            {
                Console.Error.WriteLine("[aether-sandbox-runner] self-test integrity SID mismatch: expected " + LOW_INTEGRITY_SID + ", got " + actualIntegritySid);
                return EXIT_TOKEN_ERROR;
            }

            int jobErr;
            string jobMsg;
            if (!TryCreateHardenedJobObject(options.MaxProcesses, options.MaxMemoryMb, out jobHandle, out jobErr, out jobMsg))
            {
                Console.Error.WriteLine("[aether-sandbox-runner] self-test job object failed (" + jobErr + "): " + jobMsg);
                return EXIT_JOB_ERROR;
            }

            bool appContainerOk = false;
            string appContainerSidStr = null;
            string appContainerErrMsg = null;
            selfTestProfile = "Aether.Sandbox.SelfTest." + Process.GetCurrentProcess().Id;
            int acErr;
            if (TryCreateOrOpenAppContainerProfile(selfTestProfile, out appContainerSid, out appContainerSidStr, out acErr, out appContainerErrMsg))
            {
                appContainerOk = !string.IsNullOrEmpty(appContainerSidStr) && appContainerSidStr.StartsWith("S-1-15-2-", StringComparison.OrdinalIgnoreCase);
            }
            if (options.ProtocolVersion >= PROTOCOL_VERSION_2 && options.Backend != "low-il" && !appContainerOk)
            {
                Console.Error.WriteLine("[aether-sandbox-runner] self-test AppContainer failed (" + acErr + "): " + (appContainerErrMsg ?? "invalid SID"));
                return EXIT_APPCONTAINER_ERROR;
            }

            string backend = (options.ProtocolVersion >= PROTOCOL_VERSION_2 && options.Backend != "low-il" && appContainerOk)
                ? "appcontainer"
                : "low-il";

            var sb = new StringBuilder();
            sb.Append("{");
            sb.Append("\"ok\":true,");
            sb.Append("\"protocolVersion\":").Append(options.ProtocolVersion).Append(",");
            sb.Append("\"runner\":\"aether-sandbox-runner\",");
            sb.Append("\"backend\":\"").Append(EscapeJson(backend)).Append("\",");
            sb.Append("\"integritySid\":\"").Append(EscapeJson(actualIntegritySid)).Append("\",");
            sb.Append("\"integrityLevel\":\"low\",");
            sb.Append("\"restrictedToken\":true,");
            sb.Append("\"jobObject\":true,");
            sb.Append("\"uiLimitAll\":true,");
            sb.Append("\"appContainerSupported\":").Append(appContainerOk ? "true" : "false").Append(",");
            if (!string.IsNullOrEmpty(appContainerSidStr))
            {
                sb.Append("\"appContainerSid\":\"").Append(EscapeJson(appContainerSidStr)).Append("\",");
            }
            sb.Append("\"readOnlyFsEnforced\":true,");
            sb.Append("\"workspaceWriteFsEnforced\":").Append(appContainerOk ? "true" : "false").Append(",");
            sb.Append("\"networkIsolated\":").Append(appContainerOk ? "true" : "false").Append(",");
            sb.Append("\"ptySupported\":true,");
            sb.Append("\"defaultMaxProcesses\":").Append(options.MaxProcesses);
            sb.Append("}");

            Console.Out.WriteLine(sb.ToString());
            Console.Out.Flush();
            return 0;
        }
        finally
        {
            if (appContainerSid != IntPtr.Zero)
            {
                FreeSid(appContainerSid);
                appContainerSid = IntPtr.Zero;
            }
            if (!string.IsNullOrEmpty(selfTestProfile))
            {
                try { DeleteAppContainerProfile(selfTestProfile); } catch { }
            }
            SafeCloseHandle(ref jobHandle);
            SafeCloseHandle(ref restrictedToken);
        }
    }

    private static int RunAppContainerCommand(RunnerOptions options)
    {
        IntPtr appContainerSid = IntPtr.Zero;
        IntPtr jobHandle = IntPtr.Zero;
        IntPtr hStdIn = IntPtr.Zero;
        IntPtr hStdOut = IntPtr.Zero;
        IntPtr hStdErr = IntPtr.Zero;
        IntPtr hProcess = IntPtr.Zero;
        IntPtr hThread = IntPtr.Zero;
        IntPtr envBlock = IntPtr.Zero;
        string ownedTempDir = null;
        ControlPipeSession control = null;
        ManualResetEvent stopSignal = new ManualResetEvent(false);

        bool ephemeralProfile = string.IsNullOrEmpty(options.ProfileName);
        string profileName = ephemeralProfile
            ? "Aether.Sandbox.Run." + Guid.NewGuid().ToString("N").Substring(0, 16)
            : options.ProfileName;
        bool shouldCleanupAcls = ephemeralProfile || options.CleanupAcls;
        var grantedAcls = new List<GrantedAclRecord>();

        try
        {
            if (!string.IsNullOrEmpty(options.ControlChannel))
            {
                try
                {
                    control = ControlPipeSession.TryConnect(options.ControlChannel);
                }
                catch (Exception ex)
                {
                    Console.Error.WriteLine("[aether-sandbox-runner] failed to connect control channel: " + ex.Message);
                    return EXIT_WAIT_ERROR;
                }
            }

            string appContainerSidStr;
            int acErr;
            string acMsg;
            if (!TryCreateOrOpenAppContainerProfile(profileName, out appContainerSid, out appContainerSidStr, out acErr, out acMsg))
            {
                ReportSpawnError(control, options.ProtocolVersion, acErr, "AppContainer profile setup failed: " + acMsg);
                Console.Error.WriteLine("[aether-sandbox-runner] AppContainer error (" + acErr + "): " + acMsg);
                return EXIT_APPCONTAINER_ERROR;
            }

            int jobErr;
            string jobMsg;
            if (!TryCreateHardenedJobObject(options.MaxProcesses, options.MaxMemoryMb, out jobHandle, out jobErr, out jobMsg))
            {
                ReportSpawnError(control, options.ProtocolVersion, jobErr, "job object setup failed: " + jobMsg);
                Console.Error.WriteLine("[aether-sandbox-runner] job error (" + jobErr + "): " + jobMsg);
                return EXIT_JOB_ERROR;
            }

            // AppContainer processes cannot write to the host user's default %TEMP%; always
            // provision a runner-owned isolated temp directory with AppContainer SID RW access.
            string requestedTempBase = string.IsNullOrEmpty(options.SandboxTempDir)
                ? Path.GetTempPath()
                : options.SandboxTempDir;
            int tempErr;
            string tempMsg;
            if (!TryPrepareAppContainerTempDir(requestedTempBase, appContainerSid, out ownedTempDir, out tempErr, out tempMsg))
            {
                ReportSpawnError(control, options.ProtocolVersion, tempErr, "AppContainer temp dir setup failed: " + tempMsg);
                Console.Error.WriteLine("[aether-sandbox-runner] temp dir error (" + tempErr + "): " + tempMsg);
                return EXIT_LAUNCH_ERROR;
            }
            string fsMode = options.EffectiveFsMode();
            string networkMode = options.EffectiveNetworkMode();
            string cwd = string.IsNullOrEmpty(options.Cwd) ? Environment.CurrentDirectory : options.Cwd;
            string applicationName = ResolveApplicationName(options.Cmd);

            // Build deduplicated RO and RW directory lists.
            var rwDirs = new List<string>();
            var roDirs = new List<string>();
            var seenRw = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
            var seenRo = new HashSet<string>(StringComparer.OrdinalIgnoreCase);

            if (fsMode == "workspace-write")
            {
                for (int i = 0; i < options.AllowRwPaths.Count; i++)
                {
                    AddNormalizedExistingDir(options.AllowRwPaths[i], rwDirs, seenRw);
                }
                if (rwDirs.Count == 0 && !string.IsNullOrEmpty(cwd))
                {
                    AddNormalizedExistingDir(cwd, rwDirs, seenRw);
                }
            }

            for (int i = 0; i < options.AllowRoPaths.Count; i++)
            {
                string dir = NormalizeExistingDir(options.AllowRoPaths[i]);
                if (dir != null && !seenRw.Contains(dir) && seenRo.Add(dir))
                {
                    roDirs.Add(dir);
                }
            }

            // Ensure cwd is at least readable in read-only mode.
            if (!string.IsNullOrEmpty(cwd))
            {
                string normCwd = NormalizeExistingDir(cwd);
                if (normCwd != null && !seenRw.Contains(normCwd) && seenRo.Add(normCwd))
                {
                    roDirs.Add(normCwd);
                }
            }

            // Ensure the target executable's parent directory is readable/executable by AppContainer
            // (critical for bundled toolchains under %LOCALAPPDATA%\Programs\...\toolchains\).
            if (!string.IsNullOrEmpty(applicationName))
            {
                string exeDir = Path.GetDirectoryName(applicationName);
                string normExeDir = NormalizeExistingDir(exeDir);
                if (normExeDir != null && !seenRw.Contains(normExeDir) && seenRo.Add(normExeDir))
                {
                    roDirs.Add(normExeDir);
                }
            }

            // Compute GIT_CEILING_DIRECTORIES from parents of allowed workspace directories so git
            // never walks above the sandboxed workspace root and fails stat() with Permission denied,
            // and register explicitly authorized workspace roots via GIT_CONFIG_KEY/VALUE=safe.directory
            // so elevated-owned repos work cleanly under the de-elevated AppContainer token.
            string gitCeilings = BuildGitCeilingDirectories(cwd, rwDirs);
            var gitSafeDirs = BuildGitSafeDirectories(cwd, rwDirs);
            envBlock = BuildUnicodeEnvironmentBlockWithOverrides(ownedTempDir, gitCeilings, gitSafeDirs);

            // Grant RO ACLs
            for (int i = 0; i < roDirs.Count; i++)
            {
                bool modified;
                int aclErr;
                string aclMsg;
                if (!TryEnsureDirectoryAce(roDirs[i], appContainerSid, FILE_GENERIC_READ | FILE_GENERIC_EXECUTE, false, out modified, out aclErr, out aclMsg))
                {
                    ReportSpawnError(control, options.ProtocolVersion, aclErr, "RO ACL grant failed for " + roDirs[i] + ": " + aclMsg);
                    Console.Error.WriteLine("[aether-sandbox-runner] RO ACL error for " + roDirs[i] + " (" + aclErr + "): " + aclMsg);
                    return EXIT_APPCONTAINER_ERROR;
                }
                if (modified)
                {
                    grantedAcls.Add(new GrantedAclRecord { Path = roDirs[i], IsPipe = false });
                }
            }

            // Grant non-inherited stat-only (FILE_READ_ATTRIBUTES | FILE_TRAVERSE, NO_INHERITANCE)
            // on ancestor directories of RW roots and cwd (including non-system drive roots like D:\)
            // so Node (`realpathSync` -> `lstat('D:\')`) and Git (`safe_create_leading_directories`)
            // can resolve path components without listing directory contents or reading/writing outside workspace.
            var seenAncestors = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
            var ancestorSeeds = new List<string>(rwDirs);
            if (!string.IsNullOrEmpty(cwd))
            {
                string normCwdSeed = NormalizeExistingDir(cwd);
                if (normCwdSeed != null) ancestorSeeds.Add(normCwdSeed);
            }
            for (int i = 0; i < ancestorSeeds.Count; i++)
            {
                string cur = Path.GetDirectoryName(ancestorSeeds[i]);
                while (!string.IsNullOrEmpty(cur))
                {
                    bool isDriveRoot = cur.Length == 3 && cur[1] == ':' && (cur[2] == '\\' || cur[2] == '/');
                    string normAnc = isDriveRoot ? cur : cur.TrimEnd('\\', '/');
                    if (normAnc.Length == 2 && normAnc[1] == ':') normAnc += "\\";
                    if (!seenRw.Contains(normAnc) && !seenRo.Contains(normAnc) && seenAncestors.Add(normAnc))
                    {
                        bool ancMod;
                        int ancErr;
                        string ancMsg;
                        if (TryEnsureDirectoryNonInheritedAceFast(normAnc, appContainerSid, FILE_ANCESTOR_STAT_MASK, out ancMod, out ancErr, out ancMsg) && ancMod)
                        {
                            grantedAcls.Add(new GrantedAclRecord { Path = normAnc, IsPipe = false, NonInheritedOnly = true });
                        }
                    }
                    if (isDriveRoot) break;
                    string next = Path.GetDirectoryName(normAnc);
                    if (string.Equals(next, cur, StringComparison.OrdinalIgnoreCase)) break;
                    cur = next;
                }
            }

            // Grant RW ACLs and harden .git\hooks by breaking inheritance of AppContainer RW ACE
            // and leaving only READ+EXECUTE for the AppContainer SID.
            for (int i = 0; i < rwDirs.Count; i++)
            {
                bool modified;
                int aclErr;
                string aclMsg;
                if (!TryEnsureDirectoryAce(rwDirs[i], appContainerSid, FILE_ALL_ACCESS, false, out modified, out aclErr, out aclMsg))
                {
                    ReportSpawnError(control, options.ProtocolVersion, aclErr, "RW ACL grant failed for " + rwDirs[i] + ": " + aclMsg);
                    Console.Error.WriteLine("[aether-sandbox-runner] RW ACL error for " + rwDirs[i] + " (" + aclErr + "): " + aclMsg);
                    return EXIT_APPCONTAINER_ERROR;
                }
                if (modified)
                {
                    grantedAcls.Add(new GrantedAclRecord { Path = rwDirs[i], IsPipe = false });
                }

                string gitHooksDir = Path.Combine(Path.Combine(rwDirs[i], ".git"), "hooks");
                if (Directory.Exists(gitHooksDir))
                {
                    bool hooksModified;
                    int hooksErr;
                    string hooksMsg;
                    if (TryProtectDirectoryReadOnlyForSid(gitHooksDir, appContainerSid, out hooksModified, out hooksErr, out hooksMsg) && hooksModified)
                    {
                        grantedAcls.Add(new GrantedAclRecord { Path = gitHooksDir, IsPipe = false, RestoreUnprotectedDacl = true });
                    }
                }
            }

            // Optional Named Pipe RW grants (for plugin/MCP capability channel under network=none/proxy-only)
            for (int i = 0; i < options.AllowPipePaths.Count; i++)
            {
                string pipePath = options.AllowPipePaths[i];
                if (string.IsNullOrEmpty(pipePath)) continue;
                bool pipeMod;
                int pipeErr;
                string pipeMsg;
                if (TryGrantNamedPipeAce(pipePath, appContainerSid, out pipeMod, out pipeErr, out pipeMsg) && pipeMod)
                {
                    grantedAcls.Add(new GrantedAclRecord { Path = pipePath, IsPipe = true });
                }
            }

            int handleErr;
            string handleMsg;
            if (!TryPrepareInheritableStdHandles(options.StdinMode == "pipe", out hStdIn, out hStdOut, out hStdErr, out handleErr, out handleMsg))
            {
                ReportSpawnError(control, options.ProtocolVersion, handleErr, "std handle setup failed: " + handleMsg);
                Console.Error.WriteLine("[aether-sandbox-runner] handle error (" + handleErr + "): " + handleMsg);
                return EXIT_LAUNCH_ERROR;
            }

            string commandLine = BuildCommandLine(options.Cmd, options.Args, options.VerbatimArgs);

            var capabilitySids = new List<string>();
            if (networkMode == "full")
            {
                capabilitySids.Add(CAP_INTERNET_CLIENT);
                capabilitySids.Add(CAP_INTERNET_CLIENT_SERVER);
                capabilitySids.Add(CAP_PRIVATE_NETWORK_CLIENT_SERVER);
            }
            else if (networkMode == "proxy-only")
            {
                // Allow private loopback/proxy communication only when explicitly requested via proxy-only.
                capabilitySids.Add(CAP_PRIVATE_NETWORK_CLIENT_SERVER);
            }
            // networkMode == "none" -> zero capabilities => kernel denies all outbound/inbound TCP/UDP sockets.

            ConPtySession ptySession = null;
            if (options.Pty)
            {
                int ptyErr;
                string ptyMsg;
                if (!ConPtySession.TryCreate(
                    options.PtyCols,
                    options.PtyRows,
                    options.StdinMode == "pipe",
                    out ptySession,
                    out ptyErr,
                    out ptyMsg))
                {
                    ReportSpawnError(control, options.ProtocolVersion, ptyErr, ptyMsg);
                    Console.Error.WriteLine("[aether-sandbox-runner] ConPTY initialization failed (" + ptyErr + "): " + ptyMsg);
                    return EXIT_LAUNCH_ERROR;
                }
            }

            try
            {
            uint childPid;
            int launchErr;
            string launchMsg;
            bool assignedToJob;
            if (!TrySpawnAppContainerSuspendedAndAssignJob(
                appContainerSid,
                capabilitySids,
                jobHandle,
                applicationName,
                commandLine,
                cwd,
                envBlock,
                hStdIn,
                hStdOut,
                hStdErr,
                ptySession != null ? ptySession.Handle : IntPtr.Zero,
                out hProcess,
                out hThread,
                out childPid,
                out assignedToJob,
                out launchErr,
                out launchMsg))
            {
                ReportSpawnError(control, options.ProtocolVersion, launchErr, launchMsg);
                Console.Error.WriteLine("[aether-sandbox-runner] AppContainer launch error (" + launchErr + "): " + launchMsg);
                return assignedToJob ? EXIT_LAUNCH_ERROR : EXIT_JOB_ERROR;
            }

            SafeCloseHandle(ref hStdIn);
            SafeCloseHandle(ref hStdOut);
            SafeCloseHandle(ref hStdErr);

            bool networkIsolated = (networkMode != "full");
            if (control != null)
            {
                string startedJson = "{"
                    + "\"type\":\"started\","
                    + "\"protocolVersion\":" + options.ProtocolVersion + ","
                    + "\"backend\":\"appcontainer\","
                    + "\"supervisorPid\":" + Process.GetCurrentProcess().Id + ","
                    + "\"pid\":" + childPid + ","
                    + "\"mode\":\"" + EscapeJson(fsMode) + "\","
                    + "\"fsMode\":\"" + EscapeJson(fsMode) + "\","
                    + "\"networkMode\":\"" + EscapeJson(networkMode) + "\","
                    + "\"networkIsolated\":" + (networkIsolated ? "true" : "false") + ","
                    + "\"pty\":" + (ptySession != null ? "true" : "false") + ","
                    + "\"appContainerSid\":\"" + EscapeJson(appContainerSidStr) + "\","
                    + "\"integritySid\":\"" + EscapeJson(appContainerSidStr) + "\""
                    + "}";
                control.WriteLine(startedJson);
                control.StartTerminateListener(jobHandle, stopSignal, ptySession);
            }

            uint resumeResult = ResumeThread(hThread);
            if (resumeResult == 0xFFFFFFFF)
            {
                int resumeErr = Marshal.GetLastWin32Error();
                TerminateJobObject(jobHandle, 1);
                Console.Error.WriteLine("[aether-sandbox-runner] ResumeThread failed (" + resumeErr + ")");
                return EXIT_LAUNCH_ERROR;
            }

            uint waitResult = WaitForAppContainerProcessWithCpuSpin(
                hProcess,
                jobHandle,
                control,
                options.CpuSpinPollMs,
                options.CpuSpinWindows);
            if (waitResult != 0)
            {
                int waitErr = Marshal.GetLastWin32Error();
                TerminateJobObject(jobHandle, 1);
                Console.Error.WriteLine("[aether-sandbox-runner] WaitForSingleObject failed (" + waitErr + ")");
                return EXIT_WAIT_ERROR;
            }

            uint childExitCode;
            if (!GetExitCodeProcess(hProcess, out childExitCode))
            {
                int codeErr = Marshal.GetLastWin32Error();
                Console.Error.WriteLine("[aether-sandbox-runner] GetExitCodeProcess failed (" + codeErr + ")");
                return EXIT_WAIT_ERROR;
            }

            if (ptySession != null) ptySession.CloseAndDrainOutput();
            return unchecked((int)childExitCode);
            }
            finally
            {
                if (ptySession != null) ptySession.Dispose();
            }
        }
        catch (Exception ex)
        {
            Console.Error.WriteLine("[aether-sandbox-runner] unexpected AppContainer error: " + ex.Message);
            return EXIT_WAIT_ERROR;
        }
        finally
        {
            stopSignal.Set();
            if (control != null) control.Dispose();
            SafeCloseHandle(ref hThread);
            SafeCloseHandle(ref hProcess);
            SafeCloseHandle(ref hStdIn);
            SafeCloseHandle(ref hStdOut);
            SafeCloseHandle(ref hStdErr);
            SafeCloseHandle(ref jobHandle);
            if (envBlock != IntPtr.Zero)
            {
                Marshal.FreeHGlobal(envBlock);
                envBlock = IntPtr.Zero;
            }
            stopSignal.Dispose();
            CleanupOwnedTempDir(ownedTempDir);

            if (shouldCleanupAcls && appContainerSid != IntPtr.Zero)
            {
                for (int i = grantedAcls.Count - 1; i >= 0; i--)
                {
                    if (!grantedAcls[i].IsPipe)
                    {
                        if (grantedAcls[i].NonInheritedOnly)
                        {
                            TryRevokeDirectoryNonInheritedAceFast(grantedAcls[i].Path, appContainerSid);
                        }
                        else
                        {
                            TryRevokeDirectoryAce(grantedAcls[i].Path, appContainerSid, grantedAcls[i].RestoreUnprotectedDacl);
                        }
                    }
                }
            }
            if (appContainerSid != IntPtr.Zero)
            {
                FreeSid(appContainerSid);
                appContainerSid = IntPtr.Zero;
            }
            if (ephemeralProfile)
            {
                try { DeleteAppContainerProfile(profileName); } catch { }
            }
        }
    }

    private static int RunLowIlCommand(RunnerOptions options)
    {
        IntPtr restrictedToken = IntPtr.Zero;
        IntPtr jobHandle = IntPtr.Zero;
        IntPtr hStdIn = IntPtr.Zero;
        IntPtr hStdOut = IntPtr.Zero;
        IntPtr hStdErr = IntPtr.Zero;
        IntPtr hProcess = IntPtr.Zero;
        IntPtr hThread = IntPtr.Zero;
        IntPtr envBlock = IntPtr.Zero;
        string ownedTempDir = null;
        ControlPipeSession control = null;
        ManualResetEvent stopSignal = new ManualResetEvent(false);

        try
        {
            if (!string.IsNullOrEmpty(options.ControlChannel))
            {
                try
                {
                    control = ControlPipeSession.TryConnect(options.ControlChannel);
                }
                catch (Exception ex)
                {
                    Console.Error.WriteLine("[aether-sandbox-runner] failed to connect control channel: " + ex.Message);
                    return EXIT_WAIT_ERROR;
                }
            }

            string actualIntegritySid;
            int tokenErr;
            string tokenMsg;
            if (!TryCreateLowIntegrityRestrictedToken(out restrictedToken, out actualIntegritySid, out tokenErr, out tokenMsg))
            {
                ReportSpawnError(control, options.ProtocolVersion, tokenErr, "restricted token setup failed: " + tokenMsg);
                Console.Error.WriteLine("[aether-sandbox-runner] token error (" + tokenErr + "): " + tokenMsg);
                return EXIT_TOKEN_ERROR;
            }

            int jobErr;
            string jobMsg;
            if (!TryCreateHardenedJobObject(options.MaxProcesses, options.MaxMemoryMb, out jobHandle, out jobErr, out jobMsg))
            {
                ReportSpawnError(control, options.ProtocolVersion, jobErr, "job object setup failed: " + jobMsg);
                Console.Error.WriteLine("[aether-sandbox-runner] job error (" + jobErr + "): " + jobMsg);
                return EXIT_JOB_ERROR;
            }

            if (!string.IsNullOrEmpty(options.SandboxTempDir))
            {
                int tempErr;
                string tempMsg;
                if (!TryPrepareSandboxTempDir(options.SandboxTempDir, out ownedTempDir, out tempErr, out tempMsg))
                {
                    ReportSpawnError(control, options.ProtocolVersion, tempErr, "sandbox temp dir setup failed: " + tempMsg);
                    Console.Error.WriteLine("[aether-sandbox-runner] temp dir error (" + tempErr + "): " + tempMsg);
                    return EXIT_LAUNCH_ERROR;
                }
                envBlock = BuildUnicodeEnvironmentBlockWithTemp(ownedTempDir);
            }

            int handleErr;
            string handleMsg;
            if (!TryPrepareInheritableStdHandles(options.StdinMode == "pipe", out hStdIn, out hStdOut, out hStdErr, out handleErr, out handleMsg))
            {
                ReportSpawnError(control, options.ProtocolVersion, handleErr, "std handle setup failed: " + handleMsg);
                Console.Error.WriteLine("[aether-sandbox-runner] handle error (" + handleErr + "): " + handleMsg);
                return EXIT_LAUNCH_ERROR;
            }

            string applicationName = ResolveApplicationName(options.Cmd);
            string commandLine = BuildCommandLine(options.Cmd, options.Args, options.VerbatimArgs);
            string cwd = string.IsNullOrEmpty(options.Cwd) ? Environment.CurrentDirectory : options.Cwd;

            uint childPid;
            int launchErr;
            string launchMsg;
            ConPtySession ptySession = null;
            if (options.Pty)
            {
                int ptyErr;
                string ptyMsg;
                if (!ConPtySession.TryCreate(
                    options.PtyCols,
                    options.PtyRows,
                    options.StdinMode == "pipe",
                    out ptySession,
                    out ptyErr,
                    out ptyMsg))
                {
                    ReportSpawnError(control, options.ProtocolVersion, ptyErr, ptyMsg);
                    Console.Error.WriteLine("[aether-sandbox-runner] ConPTY initialization failed (" + ptyErr + "): " + ptyMsg);
                    return EXIT_LAUNCH_ERROR;
                }
            }

            try
            {
            bool assignedToJob;
            if (!TrySpawnSuspendedAndAssignJob(
                restrictedToken,
                jobHandle,
                applicationName,
                commandLine,
                cwd,
                envBlock,
                hStdIn,
                hStdOut,
                hStdErr,
                ptySession != null ? ptySession.Handle : IntPtr.Zero,
                out hProcess,
                out hThread,
                out childPid,
                out assignedToJob,
                out launchErr,
                out launchMsg))
            {
                ReportSpawnError(control, options.ProtocolVersion, launchErr, launchMsg);
                Console.Error.WriteLine("[aether-sandbox-runner] launch error (" + launchErr + "): " + launchMsg);
                return assignedToJob ? EXIT_LAUNCH_ERROR : EXIT_JOB_ERROR;
            }

            SafeCloseHandle(ref hStdIn);
            SafeCloseHandle(ref hStdOut);
            SafeCloseHandle(ref hStdErr);

            if (control != null)
            {
                string startedJson = "{"
                    + "\"type\":\"started\","
                    + "\"protocolVersion\":" + options.ProtocolVersion + ","
                    + "\"backend\":\"low-il\","
                    + "\"supervisorPid\":" + Process.GetCurrentProcess().Id + ","
                    + "\"pid\":" + childPid + ","
                    + "\"mode\":\"" + EscapeJson(options.Mode) + "\","
                    + "\"fsMode\":\"read-only\","
                    + "\"networkMode\":\"full\","
                    + "\"networkIsolated\":false,"
                    + "\"pty\":" + (ptySession != null ? "true" : "false") + ","
                    + "\"integritySid\":\"" + EscapeJson(actualIntegritySid) + "\""
                    + "}";
                control.WriteLine(startedJson);
                control.StartTerminateListener(jobHandle, stopSignal, ptySession);
            }

            uint resumeResult = ResumeThread(hThread);
            if (resumeResult == 0xFFFFFFFF)
            {
                int resumeErr = Marshal.GetLastWin32Error();
                TerminateJobObject(jobHandle, 1);
                Console.Error.WriteLine("[aether-sandbox-runner] ResumeThread failed (" + resumeErr + ")");
                return EXIT_LAUNCH_ERROR;
            }

            uint waitResult = WaitForSingleObject(hProcess, INFINITE);
            if (waitResult != 0)
            {
                int waitErr = Marshal.GetLastWin32Error();
                TerminateJobObject(jobHandle, 1);
                Console.Error.WriteLine("[aether-sandbox-runner] WaitForSingleObject failed (" + waitErr + ")");
                return EXIT_WAIT_ERROR;
            }

            uint childExitCode;
            if (!GetExitCodeProcess(hProcess, out childExitCode))
            {
                int codeErr = Marshal.GetLastWin32Error();
                Console.Error.WriteLine("[aether-sandbox-runner] GetExitCodeProcess failed (" + codeErr + ")");
                return EXIT_WAIT_ERROR;
            }

            if (ptySession != null) ptySession.CloseAndDrainOutput();
            return unchecked((int)childExitCode);
            }
            finally
            {
                if (ptySession != null) ptySession.Dispose();
            }
        }
        catch (Exception ex)
        {
            Console.Error.WriteLine("[aether-sandbox-runner] unexpected error: " + ex.Message);
            return EXIT_WAIT_ERROR;
        }
        finally
        {
            stopSignal.Set();
            if (control != null) control.Dispose();
            SafeCloseHandle(ref hThread);
            SafeCloseHandle(ref hProcess);
            SafeCloseHandle(ref hStdIn);
            SafeCloseHandle(ref hStdOut);
            SafeCloseHandle(ref hStdErr);
            SafeCloseHandle(ref jobHandle);
            SafeCloseHandle(ref restrictedToken);
            if (envBlock != IntPtr.Zero)
            {
                Marshal.FreeHGlobal(envBlock);
                envBlock = IntPtr.Zero;
            }
            stopSignal.Dispose();
            CleanupOwnedTempDir(ownedTempDir);
        }
    }

    #region AppContainer Profile, ACL & Launch Helpers

    private static bool TryQueryJobAccounting(IntPtr jobHandle, out long totalCpuMs, out uint activeProcesses)
    {
        totalCpuMs = 0;
        activeProcesses = 0;
        if (jobHandle == IntPtr.Zero) return false;

        int size = Marshal.SizeOf(typeof(JOBOBJECT_BASIC_ACCOUNTING_INFORMATION));
        IntPtr buffer = Marshal.AllocHGlobal(size);
        try
        {
            uint returned;
            if (!QueryInformationJobObject(jobHandle, JobObjectBasicAccountingInformation, buffer, (uint)size, out returned))
            {
                return false;
            }
            JOBOBJECT_BASIC_ACCOUNTING_INFORMATION info =
                (JOBOBJECT_BASIC_ACCOUNTING_INFORMATION)Marshal.PtrToStructure(buffer, typeof(JOBOBJECT_BASIC_ACCOUNTING_INFORMATION));
            long totalTicks = info.TotalUserTime + info.TotalKernelTime;
            totalCpuMs = totalTicks > 0 ? totalTicks / 10000L : 0L;
            activeProcesses = info.ActiveProcesses;
            return true;
        }
        catch
        {
            return false;
        }
        finally
        {
            Marshal.FreeHGlobal(buffer);
        }
    }

    private static uint WaitForAppContainerProcessWithCpuSpin(
        IntPtr hProcess,
        IntPtr jobHandle,
        ControlPipeSession control,
        int pollMs,
        int requiredWindows)
    {
        if (control == null || jobHandle == IntPtr.Zero || pollMs <= 0 || requiredWindows <= 0)
        {
            return WaitForSingleObject(hProcess, INFINITE);
        }

        Stopwatch wall = Stopwatch.StartNew();
        long lastWallMs = 0;
        long lastCpuMs = 0;
        uint activeProcs = 0;
        bool hasBaseline = TryQueryJobAccounting(jobHandle, out lastCpuMs, out activeProcs);
        int highCpuStreak = 0;
        long lastEmitWallMs = -1;
        long emitCooldownMs = (long)pollMs * (long)requiredWindows;
        if (emitCooldownMs < pollMs) emitCooldownMs = pollMs;

        while (true)
        {
            uint waitResult = WaitForSingleObject(hProcess, (uint)pollMs);
            if (waitResult == WAIT_OBJECT_0) return WAIT_OBJECT_0;
            if (waitResult != WAIT_TIMEOUT) return waitResult;

            long nowWallMs = wall.ElapsedMilliseconds;
            long curCpuMs;
            uint curActiveProcs;
            if (!TryQueryJobAccounting(jobHandle, out curCpuMs, out curActiveProcs))
            {
                continue;
            }

            if (!hasBaseline)
            {
                lastWallMs = nowWallMs;
                lastCpuMs = curCpuMs;
                hasBaseline = true;
                continue;
            }

            long deltaWallMs = nowWallMs - lastWallMs;
            long deltaCpuMs = curCpuMs - lastCpuMs;
            lastWallMs = nowWallMs;
            lastCpuMs = curCpuMs;

            if (deltaWallMs >= 100 && deltaCpuMs >= 0 && (deltaCpuMs * 100L) >= (deltaWallMs * 85L))
            {
                highCpuStreak++;
                if (highCpuStreak >= requiredWindows && (lastEmitWallMs < 0 || (nowWallMs - lastEmitWallMs) >= emitCooldownMs))
                {
                    string spinJson = "{"
                        + "\"type\":\"cpu_spin\","
                        + "\"elapsedMs\":" + nowWallMs + ","
                        + "\"cpuMs\":" + curCpuMs + ","
                        + "\"deltaCpuMs\":" + deltaCpuMs + ","
                        + "\"deltaWallMs\":" + deltaWallMs + ","
                        + "\"streak\":" + highCpuStreak + ","
                        + "\"activeProcesses\":" + curActiveProcs
                        + "}";
                    control.WriteLine(spinJson);
                    lastEmitWallMs = nowWallMs;
                }
            }
            else
            {
                highCpuStreak = 0;
            }
        }
    }

    private static bool TryCreateOrOpenAppContainerProfile(
        string profileName,
        out IntPtr appContainerSid,
        out string sidString,
        out int errorCode,
        out string message)
    {
        appContainerSid = IntPtr.Zero;
        sidString = null;
        errorCode = 0;
        message = null;

        int hr = CreateAppContainerProfile(
            profileName,
            "Aether Sandbox",
            "Aether OS Sandbox AppContainer Profile",
            IntPtr.Zero,
            0,
            out appContainerSid);

        if (hr == HRESULT_ERROR_ALREADY_EXISTS)
        {
            hr = DeriveAppContainerSidFromAppContainerName(profileName, out appContainerSid);
        }

        if (hr != 0 || appContainerSid == IntPtr.Zero)
        {
            errorCode = hr;
            message = "Create/DeriveAppContainerProfile failed (HRESULT=0x" + hr.ToString("X8") + ")";
            return false;
        }

        IntPtr sidStrPtr = IntPtr.Zero;
        try
        {
            if (!ConvertSidToStringSidW(appContainerSid, out sidStrPtr) || sidStrPtr == IntPtr.Zero)
            {
                errorCode = Marshal.GetLastWin32Error();
                message = "ConvertSidToStringSidW(AppContainer) failed: " + new Win32Exception(errorCode).Message;
                FreeSid(appContainerSid);
                appContainerSid = IntPtr.Zero;
                return false;
            }
            sidString = Marshal.PtrToStringUni(sidStrPtr);
            return true;
        }
        finally
        {
            if (sidStrPtr != IntPtr.Zero) LocalFree(sidStrPtr);
        }
    }

    private static bool TryPrepareAppContainerTempDir(
        string baseDir,
        IntPtr appContainerSid,
        out string ownedTempDir,
        out int win32Error,
        out string message)
    {
        ownedTempDir = null;
        win32Error = 0;
        message = null;

        try
        {
            string fullBase = Path.GetFullPath(baseDir);
            ownedTempDir = Directory.Exists(fullBase)
                ? Path.Combine(fullBase, "aether-ac-" + Guid.NewGuid().ToString("N"))
                : fullBase;
            Directory.CreateDirectory(ownedTempDir);

            bool modified;
            if (!TryEnsureDirectoryAce(ownedTempDir, appContainerSid, FILE_ALL_ACCESS, false, out modified, out win32Error, out message))
            {
                CleanupOwnedTempDir(ownedTempDir);
                ownedTempDir = null;
                return false;
            }
            return true;
        }
        catch (Exception ex)
        {
            win32Error = 1;
            message = ex.Message;
            CleanupOwnedTempDir(ownedTempDir);
            ownedTempDir = null;
            return false;
        }
    }

    private static string NormalizeExistingDir(string rawPath)
    {
        if (string.IsNullOrEmpty(rawPath)) return null;
        try
        {
            string full = Path.GetFullPath(rawPath).TrimEnd('\\', '/');
            if (full.Length == 2 && full[1] == ':') full += "\\";
            if (Directory.Exists(full)) return full;
            if (File.Exists(full))
            {
                string parent = Path.GetDirectoryName(full);
                if (!string.IsNullOrEmpty(parent) && Directory.Exists(parent)) return parent;
            }
        }
        catch
        {
            // Ignore malformed paths.
        }
        return null;
    }

    private static void AddNormalizedExistingDir(string rawPath, List<string> target, HashSet<string> seen)
    {
        string norm = NormalizeExistingDir(rawPath);
        if (norm != null && seen.Add(norm))
        {
            target.Add(norm);
        }
    }

    /// <summary>
    /// Fast, zero-recursion DACL update on a single directory object via SetFileSecurityW.
    /// Never walks child files/subdirectories (critical for high-level ancestor dirs like C:\Users\...).
    /// </summary>
    private static bool TryEnsureDirectoryNonInheritedAceFast(
        string dirPath,
        IntPtr trusteeSid,
        uint accessMask,
        out bool modified,
        out int win32Error,
        out string message)
    {
        modified = false;
        win32Error = 0;
        message = null;

        IntPtr pOldDacl = IntPtr.Zero;
        IntPtr pSd = IntPtr.Zero;
        IntPtr pNewDacl = IntPtr.Zero;
        IntPtr pWriteSd = IntPtr.Zero;
        try
        {
            uint getStatus = GetNamedSecurityInfoW(
                dirPath,
                SE_FILE_OBJECT,
                DACL_SECURITY_INFORMATION,
                IntPtr.Zero,
                IntPtr.Zero,
                out pOldDacl,
                IntPtr.Zero,
                out pSd);
            if (getStatus != 0)
            {
                win32Error = unchecked((int)getStatus);
                message = "GetNamedSecurityInfoW(fast) failed";
                return false;
            }

            if (DaclAlreadyContainsSidAce(pOldDacl, trusteeSid, accessMask, false))
            {
                return true;
            }

            IntPtr allAppsSid;
            if (ConvertStringSidToSidW(ALL_APP_PACKAGES_SID, out allAppsSid) && allAppsSid != IntPtr.Zero)
            {
                try
                {
                    if (DaclAlreadyContainsSidAce(pOldDacl, allAppsSid, accessMask, false))
                    {
                        return true;
                    }
                }
                finally
                {
                    LocalFree(allAppsSid);
                }
            }

            EXPLICIT_ACCESS ea = new EXPLICIT_ACCESS();
            ea.grfAccessPermissions = accessMask;
            ea.grfAccessMode = GRANT_ACCESS;
            ea.grfInheritance = NO_INHERITANCE;
            ea.Trustee.pMultipleTrustee = IntPtr.Zero;
            ea.Trustee.MultipleTrusteeOperation = NO_MULTIPLE_TRUSTEE;
            ea.Trustee.TrusteeForm = TRUSTEE_IS_SID;
            ea.Trustee.TrusteeType = TRUSTEE_IS_UNKNOWN;
            ea.Trustee.ptstrName = trusteeSid;

            uint mergeStatus = SetEntriesInAclW(1, ref ea, pOldDacl, out pNewDacl);
            if (mergeStatus != 0)
            {
                win32Error = unchecked((int)mergeStatus);
                message = "SetEntriesInAclW(fast) failed";
                return false;
            }

            pWriteSd = Marshal.AllocHGlobal(64);
            if (!InitializeSecurityDescriptor(pWriteSd, 1) || !SetSecurityDescriptorDacl(pWriteSd, true, pNewDacl, false))
            {
                win32Error = Marshal.GetLastWin32Error();
                message = "InitializeSecurityDescriptor(fast) failed";
                return false;
            }

            if (!SetFileSecurityW(dirPath, DACL_SECURITY_INFORMATION, pWriteSd))
            {
                win32Error = Marshal.GetLastWin32Error();
                message = "SetFileSecurityW(fast) failed";
                return false;
            }

            modified = true;
            return true;
        }
        finally
        {
            if (pWriteSd != IntPtr.Zero) Marshal.FreeHGlobal(pWriteSd);
            if (pNewDacl != IntPtr.Zero) LocalFree(pNewDacl);
            if (pSd != IntPtr.Zero) LocalFree(pSd);
        }
    }

    private static void TryRevokeDirectoryNonInheritedAceFast(string dirPath, IntPtr trusteeSid)
    {
        if (string.IsNullOrEmpty(dirPath) || !Directory.Exists(dirPath)) return;
        IntPtr pOldDacl = IntPtr.Zero;
        IntPtr pSd = IntPtr.Zero;
        IntPtr pNewDacl = IntPtr.Zero;
        IntPtr pWriteSd = IntPtr.Zero;
        try
        {
            uint getStatus = GetNamedSecurityInfoW(
                dirPath,
                SE_FILE_OBJECT,
                DACL_SECURITY_INFORMATION,
                IntPtr.Zero,
                IntPtr.Zero,
                out pOldDacl,
                IntPtr.Zero,
                out pSd);
            if (getStatus != 0 || pOldDacl == IntPtr.Zero) return;

            EXPLICIT_ACCESS ea = new EXPLICIT_ACCESS();
            ea.grfAccessPermissions = 0;
            ea.grfAccessMode = REVOKE_ACCESS;
            ea.grfInheritance = NO_INHERITANCE;
            ea.Trustee.pMultipleTrustee = IntPtr.Zero;
            ea.Trustee.MultipleTrusteeOperation = NO_MULTIPLE_TRUSTEE;
            ea.Trustee.TrusteeForm = TRUSTEE_IS_SID;
            ea.Trustee.TrusteeType = TRUSTEE_IS_UNKNOWN;
            ea.Trustee.ptstrName = trusteeSid;

            uint mergeStatus = SetEntriesInAclW(1, ref ea, pOldDacl, out pNewDacl);
            if (mergeStatus != 0 || pNewDacl == IntPtr.Zero) return;

            pWriteSd = Marshal.AllocHGlobal(64);
            if (!InitializeSecurityDescriptor(pWriteSd, 1) || !SetSecurityDescriptorDacl(pWriteSd, true, pNewDacl, false))
            {
                return;
            }
            SetFileSecurityW(dirPath, DACL_SECURITY_INFORMATION, pWriteSd);
        }
        catch
        {
            // Best-effort cleanup.
        }
        finally
        {
            if (pWriteSd != IntPtr.Zero) Marshal.FreeHGlobal(pWriteSd);
            if (pNewDacl != IntPtr.Zero) LocalFree(pNewDacl);
            if (pSd != IntPtr.Zero) LocalFree(pSd);
        }
    }

    private static bool TryEnsureDirectoryAce(
        string dirPath,
        IntPtr trusteeSid,
        uint accessMask,
        bool isDeny,
        out bool modified,
        out int win32Error,
        out string message)
    {
        return TryEnsureDirectoryAceWithInheritance(
            dirPath,
            trusteeSid,
            accessMask,
            isDeny,
            SUB_CONTAINERS_AND_OBJECTS_INHERIT,
            out modified,
            out win32Error,
            out message);
    }

    private static Mutex AcquireDirectoryAclMutex(string dirPath)
    {
        try
        {
            string normalized = Path.GetFullPath(dirPath).TrimEnd('\\', '/').ToLowerInvariant();
            byte[] hash;
            using (var sha = SHA256.Create())
            {
                hash = sha.ComputeHash(Encoding.UTF8.GetBytes(normalized));
            }
            var sb = new StringBuilder(16);
            for (int i = 0; i < 8; i++) sb.Append(hash[i].ToString("x2"));
            string mutexName = "Local\\AetherSandboxAcl_" + sb.ToString();
            var mutex = new Mutex(false, mutexName);
            bool acquired = false;
            try
            {
                acquired = mutex.WaitOne(15000);
            }
            catch (AbandonedMutexException)
            {
                acquired = true;
            }
            if (!acquired)
            {
                mutex.Close();
                return null;
            }
            return mutex;
        }
        catch
        {
            return null;
        }
    }

    private static void ReleaseDirectoryAclMutex(Mutex mutex)
    {
        if (mutex == null) return;
        try { mutex.ReleaseMutex(); } catch { }
        try { mutex.Close(); } catch { }
    }

    private static bool TryEnsureDirectoryAceWithInheritance(
        string dirPath,
        IntPtr trusteeSid,
        uint accessMask,
        bool isDeny,
        uint inheritanceFlags,
        out bool modified,
        out int win32Error,
        out string message)
    {
        modified = false;
        win32Error = 0;
        message = null;

        // Fast lock-free idempotency check: skip cross-process Mutex and SetNamedSecurityInfoW
        // whenever the directory root DACL already satisfies the target SID ACE.
        if (IsDirectoryAceAlreadySatisfied(dirPath, trusteeSid, accessMask, isDeny, inheritanceFlags, out win32Error, out message))
        {
            return true;
        }
        if (win32Error != 0)
        {
            return false;
        }

        Mutex aclMutex = AcquireDirectoryAclMutex(dirPath);
        IntPtr pOldDacl = IntPtr.Zero;
        IntPtr pSd = IntPtr.Zero;
        IntPtr pNewDacl = IntPtr.Zero;
        try
        {
            uint getStatus = GetNamedSecurityInfoW(
                dirPath,
                SE_FILE_OBJECT,
                DACL_SECURITY_INFORMATION,
                IntPtr.Zero,
                IntPtr.Zero,
                out pOldDacl,
                IntPtr.Zero,
                out pSd);
            if (getStatus != 0)
            {
                win32Error = unchecked((int)getStatus);
                message = "GetNamedSecurityInfoW failed: " + new Win32Exception(win32Error).Message;
                return false;
            }

            // Double-checked under cross-process Mutex so concurrent sandbox launches sharing
            // a deterministic workspace profile never race or redundantly propagate ACLs.
            if (DaclAlreadySatisfiesSidAce(pOldDacl, trusteeSid, accessMask, isDeny, inheritanceFlags))
            {
                return true;
            }

            // System & shared program directories (e.g. C:\Windows\System32, C:\Program Files\...)
            // already grant read+execute to ALL APPLICATION PACKAGES (S-1-15-2-1) via split non-inheriting +
            // inherit-only ACEs and are not DACL-writable by non-admin users. Skip SetNamedSecurityInfoW when satisfied.
            if (!isDeny && (accessMask & ~(FILE_GENERIC_READ | FILE_GENERIC_EXECUTE)) == 0)
            {
                IntPtr allAppsSid;
                if (ConvertStringSidToSidW(ALL_APP_PACKAGES_SID, out allAppsSid) && allAppsSid != IntPtr.Zero)
                {
                    try
                    {
                        if (DaclAlreadySatisfiesSidAce(pOldDacl, allAppsSid, accessMask, false, 0))
                        {
                            return true;
                        }
                    }
                    finally
                    {
                        LocalFree(allAppsSid);
                    }
                }
            }

            EXPLICIT_ACCESS ea = new EXPLICIT_ACCESS();
            ea.grfAccessPermissions = accessMask;
            ea.grfAccessMode = isDeny ? DENY_ACCESS : GRANT_ACCESS;
            ea.grfInheritance = inheritanceFlags;
            ea.Trustee.pMultipleTrustee = IntPtr.Zero;
            ea.Trustee.MultipleTrusteeOperation = NO_MULTIPLE_TRUSTEE;
            ea.Trustee.TrusteeForm = TRUSTEE_IS_SID;
            ea.Trustee.TrusteeType = TRUSTEE_IS_UNKNOWN;
            ea.Trustee.ptstrName = trusteeSid;

            uint mergeStatus = SetEntriesInAclW(1, ref ea, pOldDacl, out pNewDacl);
            if (mergeStatus != 0)
            {
                win32Error = unchecked((int)mergeStatus);
                message = "SetEntriesInAclW failed: " + new Win32Exception(win32Error).Message;
                return false;
            }

            uint setStatus = SetNamedSecurityInfoW(
                dirPath,
                SE_FILE_OBJECT,
                DACL_SECURITY_INFORMATION,
                IntPtr.Zero,
                IntPtr.Zero,
                pNewDacl,
                IntPtr.Zero);
            if (setStatus != 0)
            {
                win32Error = unchecked((int)setStatus);
                message = "SetNamedSecurityInfoW(DACL) failed: " + new Win32Exception(win32Error).Message;
                return false;
            }

            modified = true;
            return true;
        }
        finally
        {
            if (pNewDacl != IntPtr.Zero) LocalFree(pNewDacl);
            if (pSd != IntPtr.Zero) LocalFree(pSd);
            ReleaseDirectoryAclMutex(aclMutex);
        }
    }

    private static bool IsDirectoryAceAlreadySatisfied(
        string dirPath,
        IntPtr trusteeSid,
        uint accessMask,
        bool isDeny,
        uint inheritanceFlags,
        out int win32Error,
        out string message)
    {
        win32Error = 0;
        message = null;
        IntPtr pOldDacl = IntPtr.Zero;
        IntPtr pSd = IntPtr.Zero;
        try
        {
            uint getStatus = GetNamedSecurityInfoW(
                dirPath,
                SE_FILE_OBJECT,
                DACL_SECURITY_INFORMATION,
                IntPtr.Zero,
                IntPtr.Zero,
                out pOldDacl,
                IntPtr.Zero,
                out pSd);
            if (getStatus != 0)
            {
                win32Error = unchecked((int)getStatus);
                message = "GetNamedSecurityInfoW failed: " + new Win32Exception(win32Error).Message;
                return false;
            }
            if (DaclAlreadySatisfiesSidAce(pOldDacl, trusteeSid, accessMask, isDeny, inheritanceFlags))
            {
                return true;
            }
            if (!isDeny && (accessMask & ~(FILE_GENERIC_READ | FILE_GENERIC_EXECUTE)) == 0)
            {
                IntPtr allAppsSid;
                if (ConvertStringSidToSidW(ALL_APP_PACKAGES_SID, out allAppsSid) && allAppsSid != IntPtr.Zero)
                {
                    try
                    {
                        if (DaclAlreadySatisfiesSidAce(pOldDacl, allAppsSid, accessMask, false, 0))
                        {
                            return true;
                        }
                    }
                    finally
                    {
                        LocalFree(allAppsSid);
                    }
                }
            }
            return false;
        }
        finally
        {
            if (pSd != IntPtr.Zero) LocalFree(pSd);
        }
    }

    private static bool TryGrantNamedPipeAce(
        string pipePath,
        IntPtr trusteeSid,
        out bool modified,
        out int win32Error,
        out string message)
    {
        modified = false;
        win32Error = 0;
        message = null;

        IntPtr pOldDacl = IntPtr.Zero;
        IntPtr pSd = IntPtr.Zero;
        IntPtr pNewDacl = IntPtr.Zero;
        try
        {
            uint getStatus = GetNamedSecurityInfoW(
                pipePath,
                SE_FILE_OBJECT,
                DACL_SECURITY_INFORMATION,
                IntPtr.Zero,
                IntPtr.Zero,
                out pOldDacl,
                IntPtr.Zero,
                out pSd);
            if (getStatus != 0)
            {
                win32Error = unchecked((int)getStatus);
                message = "GetNamedSecurityInfoW(pipe) failed: " + new Win32Exception(win32Error).Message;
                return false;
            }

            EXPLICIT_ACCESS ea = new EXPLICIT_ACCESS();
            ea.grfAccessPermissions = PIPE_RW_ACCESS;
            ea.grfAccessMode = GRANT_ACCESS;
            ea.grfInheritance = NO_INHERITANCE;
            ea.Trustee.pMultipleTrustee = IntPtr.Zero;
            ea.Trustee.MultipleTrusteeOperation = NO_MULTIPLE_TRUSTEE;
            ea.Trustee.TrusteeForm = TRUSTEE_IS_SID;
            ea.Trustee.TrusteeType = TRUSTEE_IS_UNKNOWN;
            ea.Trustee.ptstrName = trusteeSid;

            uint mergeStatus = SetEntriesInAclW(1, ref ea, pOldDacl, out pNewDacl);
            if (mergeStatus != 0)
            {
                win32Error = unchecked((int)mergeStatus);
                message = "SetEntriesInAclW(pipe) failed: " + new Win32Exception(win32Error).Message;
                return false;
            }

            uint setStatus = SetNamedSecurityInfoW(
                pipePath,
                SE_FILE_OBJECT,
                DACL_SECURITY_INFORMATION,
                IntPtr.Zero,
                IntPtr.Zero,
                pNewDacl,
                IntPtr.Zero);
            if (setStatus != 0)
            {
                win32Error = unchecked((int)setStatus);
                message = "SetNamedSecurityInfoW(pipe) failed: " + new Win32Exception(win32Error).Message;
                return false;
            }

            modified = true;
            return true;
        }
        finally
        {
            if (pNewDacl != IntPtr.Zero) LocalFree(pNewDacl);
            if (pSd != IntPtr.Zero) LocalFree(pSd);
        }
    }

    private static bool IsHooksDaclProtectedForSid(IntPtr pSd, IntPtr pDacl, IntPtr trusteeSid)
    {
        if (pSd == IntPtr.Zero || pDacl == IntPtr.Zero || trusteeSid == IntPtr.Zero) return false;
        ushort control;
        uint revision;
        if (!GetSecurityDescriptorControl(pSd, out control, out revision)) return false;
        if ((control & SE_DACL_PROTECTED) == 0) return false;

        ACL_SIZE_INFORMATION sizeInfo;
        if (!GetAclInformation(pDacl, out sizeInfo, (uint)Marshal.SizeOf(typeof(ACL_SIZE_INFORMATION)), 2)) return false;

        uint requiredRo = FILE_GENERIC_READ | FILE_GENERIC_EXECUTE;
        bool hasRo = false;
        for (uint i = 0; i < sizeInfo.AceCount; i++)
        {
            IntPtr pAce;
            if (!GetAce(pDacl, i, out pAce) || pAce == IntPtr.Zero) continue;
            ACE_HEADER hdr = (ACE_HEADER)Marshal.PtrToStructure(pAce, typeof(ACE_HEADER));
            if (hdr.AceType != ACCESS_ALLOWED_ACE_TYPE) continue;
            IntPtr pAceSid = new IntPtr(pAce.ToInt64() + 8);
            if (!EqualSid(pAceSid, trusteeSid)) continue;
            uint mask = unchecked((uint)Marshal.ReadInt32(pAce, 4));
            if ((mask & FILE_WRITE_DENY_MASK) != 0) return false;
            if ((hdr.AceFlags & INHERIT_ONLY_ACE) == 0 &&
                (hdr.AceFlags & SUB_CONTAINERS_AND_OBJECTS_INHERIT) == SUB_CONTAINERS_AND_OBJECTS_INHERIT &&
                (mask & requiredRo) == requiredRo)
            {
                hasRo = true;
            }
        }
        return hasRo;
    }

    private static bool DaclContainsAnyAppContainerPackageSid(IntPtr pDacl)
    {
        if (pDacl == IntPtr.Zero) return false;
        ACL_SIZE_INFORMATION sizeInfo;
        if (!GetAclInformation(pDacl, out sizeInfo, (uint)Marshal.SizeOf(typeof(ACL_SIZE_INFORMATION)), 2)) return false;
        for (uint i = 0; i < sizeInfo.AceCount; i++)
        {
            IntPtr pAce;
            if (!GetAce(pDacl, i, out pAce) || pAce == IntPtr.Zero) continue;
            ACE_HEADER hdr = (ACE_HEADER)Marshal.PtrToStructure(pAce, typeof(ACE_HEADER));
            if (hdr.AceType != ACCESS_ALLOWED_ACE_TYPE && hdr.AceType != ACCESS_DENIED_ACE_TYPE) continue;
            IntPtr pAceSid = new IntPtr(pAce.ToInt64() + 8);
            IntPtr sidStrPtr;
            if (ConvertSidToStringSidW(pAceSid, out sidStrPtr) && sidStrPtr != IntPtr.Zero)
            {
                try
                {
                    string sidStr = Marshal.PtrToStringUni(sidStrPtr);
                    if (!string.IsNullOrEmpty(sidStr) &&
                        sidStr.StartsWith("S-1-15-2-", StringComparison.OrdinalIgnoreCase) &&
                        !string.Equals(sidStr, ALL_APP_PACKAGES_SID, StringComparison.OrdinalIgnoreCase))
                    {
                        return true;
                    }
                }
                finally
                {
                    LocalFree(sidStrPtr);
                }
            }
        }
        return false;
    }

    private static bool TryProtectDirectoryReadOnlyForSid(
        string dirPath,
        IntPtr trusteeSid,
        out bool modified,
        out int win32Error,
        out string message)
    {
        // Note: Windows NT kernel AppContainer package-SID access check ignores ACCESS_DENIED_ACE
        // when an inherited ALLOW(F) for the same Package SID is present. Therefore we enforce
        // read-only .git\hooks via PROTECTED_DACL (stripping only trusteeSid's write inheritance),
        // serialized by a cross-process named Mutex with an idempotent fast path AND ref-counted
        // UNPROTECTED_DACL restoration in TryRevokeDirectoryAce (which keeps PROTECTED_DACL whenever
        // any other AppContainer SID remains on .git\hooks), eliminating concurrency races.
        modified = false;
        win32Error = 0;
        message = null;

        // Lock-free idempotency fast path
        {
            IntPtr pCheckDacl = IntPtr.Zero;
            IntPtr pCheckSd = IntPtr.Zero;
            try
            {
                uint status = GetNamedSecurityInfoW(
                    dirPath,
                    SE_FILE_OBJECT,
                    DACL_SECURITY_INFORMATION,
                    IntPtr.Zero,
                    IntPtr.Zero,
                    out pCheckDacl,
                    IntPtr.Zero,
                    out pCheckSd);
                if (status == 0 && IsHooksDaclProtectedForSid(pCheckSd, pCheckDacl, trusteeSid))
                {
                    return true;
                }
            }
            finally
            {
                if (pCheckSd != IntPtr.Zero) LocalFree(pCheckSd);
            }
        }

        Mutex aclMutex = AcquireDirectoryAclMutex(dirPath);
        IntPtr pOldDacl = IntPtr.Zero;
        IntPtr pSd = IntPtr.Zero;
        IntPtr pStrippedDacl = IntPtr.Zero;
        IntPtr pFinalDacl = IntPtr.Zero;
        try
        {
            uint getStatus = GetNamedSecurityInfoW(
                dirPath,
                SE_FILE_OBJECT,
                DACL_SECURITY_INFORMATION,
                IntPtr.Zero,
                IntPtr.Zero,
                out pOldDacl,
                IntPtr.Zero,
                out pSd);
            if (getStatus != 0)
            {
                win32Error = unchecked((int)getStatus);
                message = "GetNamedSecurityInfoW(protect) failed: " + new Win32Exception(win32Error).Message;
                return false;
            }

            if (IsHooksDaclProtectedForSid(pSd, pOldDacl, trusteeSid))
            {
                return true;
            }

            ACL_SIZE_INFORMATION sizeInfo = new ACL_SIZE_INFORMATION();
            if (pOldDacl != IntPtr.Zero && !GetAclInformation(pOldDacl, out sizeInfo, (uint)Marshal.SizeOf(typeof(ACL_SIZE_INFORMATION)), 2))
            {
                win32Error = Marshal.GetLastWin32Error();
                message = "GetAclInformation(protect) failed: " + new Win32Exception(win32Error).Message;
                return false;
            }

            uint allocBytes = sizeInfo.AclBytesInUse + 256;
            if (allocBytes < 256) allocBytes = 256;
            pStrippedDacl = Marshal.AllocHGlobal((int)allocBytes);
            if (!InitializeAcl(pStrippedDacl, allocBytes, 2))
            {
                win32Error = Marshal.GetLastWin32Error();
                message = "InitializeAcl(protect) failed: " + new Win32Exception(win32Error).Message;
                return false;
            }

            for (uint i = 0; i < sizeInfo.AceCount; i++)
            {
                IntPtr pAce;
                if (!GetAce(pOldDacl, i, out pAce) || pAce == IntPtr.Zero) continue;
                ACE_HEADER hdr = (ACE_HEADER)Marshal.PtrToStructure(pAce, typeof(ACE_HEADER));
                if (hdr.AceType == ACCESS_ALLOWED_ACE_TYPE || hdr.AceType == ACCESS_DENIED_ACE_TYPE)
                {
                    IntPtr pAceSid = new IntPtr(pAce.ToInt64() + 8);
                    if (EqualSid(pAceSid, trusteeSid))
                    {
                        continue; // Drop inherited/explicit ACEs for this AppContainer SID only
                    }
                }
                if (!AddAce(pStrippedDacl, 2, 0xFFFFFFFF, pAce, hdr.AceSize))
                {
                    win32Error = Marshal.GetLastWin32Error();
                    message = "AddAce(protect) failed: " + new Win32Exception(win32Error).Message;
                    return false;
                }
            }

            EXPLICIT_ACCESS roEa = new EXPLICIT_ACCESS();
            roEa.grfAccessPermissions = FILE_GENERIC_READ | FILE_GENERIC_EXECUTE;
            roEa.grfAccessMode = GRANT_ACCESS;
            roEa.grfInheritance = SUB_CONTAINERS_AND_OBJECTS_INHERIT;
            roEa.Trustee.pMultipleTrustee = IntPtr.Zero;
            roEa.Trustee.MultipleTrusteeOperation = NO_MULTIPLE_TRUSTEE;
            roEa.Trustee.TrusteeForm = TRUSTEE_IS_SID;
            roEa.Trustee.TrusteeType = TRUSTEE_IS_UNKNOWN;
            roEa.Trustee.ptstrName = trusteeSid;

            uint grantStatus = SetEntriesInAclW(1, ref roEa, pStrippedDacl, out pFinalDacl);
            if (grantStatus != 0)
            {
                win32Error = unchecked((int)grantStatus);
                message = "SetEntriesInAclW(ro-hooks) failed: " + new Win32Exception(win32Error).Message;
                return false;
            }

            uint setStatus = SetNamedSecurityInfoW(
                dirPath,
                SE_FILE_OBJECT,
                DACL_SECURITY_INFORMATION | PROTECTED_DACL_SECURITY_INFORMATION,
                IntPtr.Zero,
                IntPtr.Zero,
                pFinalDacl,
                IntPtr.Zero);
            if (setStatus != 0)
            {
                win32Error = unchecked((int)setStatus);
                message = "SetNamedSecurityInfoW(protected-hooks) failed: " + new Win32Exception(win32Error).Message;
                return false;
            }

            modified = true;
            return true;
        }
        finally
        {
            if (pFinalDacl != IntPtr.Zero) LocalFree(pFinalDacl);
            if (pStrippedDacl != IntPtr.Zero) Marshal.FreeHGlobal(pStrippedDacl);
            if (pSd != IntPtr.Zero) LocalFree(pSd);
            ReleaseDirectoryAclMutex(aclMutex);
        }
    }

    private static void TryRevokeDirectoryAce(string dirPath, IntPtr trusteeSid, bool restoreUnprotected)
    {
        if (string.IsNullOrEmpty(dirPath) || !Directory.Exists(dirPath)) return;
        Mutex aclMutex = AcquireDirectoryAclMutex(dirPath);
        IntPtr pOldDacl = IntPtr.Zero;
        IntPtr pSd = IntPtr.Zero;
        IntPtr pNewDacl = IntPtr.Zero;
        try
        {
            uint getStatus = GetNamedSecurityInfoW(
                dirPath,
                SE_FILE_OBJECT,
                DACL_SECURITY_INFORMATION,
                IntPtr.Zero,
                IntPtr.Zero,
                out pOldDacl,
                IntPtr.Zero,
                out pSd);
            if (getStatus != 0 || pOldDacl == IntPtr.Zero) return;

            EXPLICIT_ACCESS ea = new EXPLICIT_ACCESS();
            ea.grfAccessPermissions = 0;
            ea.grfAccessMode = REVOKE_ACCESS;
            ea.grfInheritance = SUB_CONTAINERS_AND_OBJECTS_INHERIT;
            ea.Trustee.pMultipleTrustee = IntPtr.Zero;
            ea.Trustee.MultipleTrusteeOperation = NO_MULTIPLE_TRUSTEE;
            ea.Trustee.TrusteeForm = TRUSTEE_IS_SID;
            ea.Trustee.TrusteeType = TRUSTEE_IS_UNKNOWN;
            ea.Trustee.ptstrName = trusteeSid;

            uint mergeStatus = SetEntriesInAclW(1, ref ea, pOldDacl, out pNewDacl);
            if (mergeStatus != 0 || pNewDacl == IntPtr.Zero) return;

            uint secInfo = DACL_SECURITY_INFORMATION;
            // Only unprotect .git\hooks once NO other AppContainer package SIDs remain on this directory;
            // otherwise keep PROTECTED_DACL intact so concurrent or persistent profiles stay write-blocked.
            if (restoreUnprotected && !DaclContainsAnyAppContainerPackageSid(pNewDacl))
            {
                secInfo |= UNPROTECTED_DACL_SECURITY_INFORMATION;
            }

            SetNamedSecurityInfoW(
                dirPath,
                SE_FILE_OBJECT,
                secInfo,
                IntPtr.Zero,
                IntPtr.Zero,
                pNewDacl,
                IntPtr.Zero);
        }
        catch
        {
            // Best-effort ACL cleanup.
        }
        finally
        {
            if (pNewDacl != IntPtr.Zero) LocalFree(pNewDacl);
            if (pSd != IntPtr.Zero) LocalFree(pSd);
            ReleaseDirectoryAclMutex(aclMutex);
        }
    }

    private static bool DaclAlreadyContainsSidAce(IntPtr pDacl, IntPtr trusteeSid, uint requiredMask, bool isDeny)
    {
        return DaclAlreadySatisfiesSidAce(pDacl, trusteeSid, requiredMask, isDeny, 0);
    }

    private static bool DaclAlreadySatisfiesSidAce(
        IntPtr pDacl,
        IntPtr trusteeSid,
        uint requiredMask,
        bool isDeny,
        uint requiredInheritanceFlags)
    {
        if (pDacl == IntPtr.Zero || trusteeSid == IntPtr.Zero) return false;
        ACL_SIZE_INFORMATION sizeInfo;
        if (!GetAclInformation(pDacl, out sizeInfo, (uint)Marshal.SizeOf(typeof(ACL_SIZE_INFORMATION)), 2))
        {
            return false;
        }
        byte expectedType = isDeny ? ACCESS_DENIED_ACE_TYPE : ACCESS_ALLOWED_ACE_TYPE;
        byte requiredInh = (byte)(requiredInheritanceFlags & 0x03);
        for (uint i = 0; i < sizeInfo.AceCount; i++)
        {
            IntPtr pAce;
            if (!GetAce(pDacl, i, out pAce) || pAce == IntPtr.Zero) continue;
            ACE_HEADER header = (ACE_HEADER)Marshal.PtrToStructure(pAce, typeof(ACE_HEADER));
            if (header.AceType != expectedType) continue;
            if ((header.AceFlags & INHERIT_ONLY_ACE) != 0) continue;
            if (requiredInh != 0 && (header.AceFlags & requiredInh) != requiredInh) continue;
            uint mask = unchecked((uint)Marshal.ReadInt32(pAce, 4));
            if ((mask & requiredMask) != requiredMask) continue;
            IntPtr pAceSid = new IntPtr(pAce.ToInt64() + 8);
            if (EqualSid(pAceSid, trusteeSid))
            {
                return true;
            }
        }
        return false;
    }

    private static bool TrySpawnAppContainerSuspendedAndAssignJob(
        IntPtr appContainerSid,
        List<string> capabilitySidStrings,
        IntPtr jobHandle,
        string applicationName,
        string commandLine,
        string cwd,
        IntPtr envBlock,
        IntPtr hStdIn,
        IntPtr hStdOut,
        IntPtr hStdErr,
        IntPtr hPC,
        out IntPtr hProcess,
        out IntPtr hThread,
        out uint childPid,
        out bool jobAssignmentSucceeded,
        out int win32Error,
        out string message)
    {
        hProcess = IntPtr.Zero;
        hThread = IntPtr.Zero;
        childPid = 0;
        jobAssignmentSucceeded = true;
        win32Error = 0;
        message = null;

        uint baseFlags = CREATE_SUSPENDED | EXTENDED_STARTUPINFO_PRESENT;
        if (hPC == IntPtr.Zero)
        {
            baseFlags |= CREATE_NO_WINDOW;
        }
        if (envBlock != IntPtr.Zero)
        {
            baseFlags |= CREATE_UNICODE_ENVIRONMENT;
        }

        for (int attempt = 0; attempt < 2; attempt++)
        {
            uint flags = attempt == 0 ? baseFlags : (baseFlags | CREATE_BREAKAWAY_FROM_JOB);
            PROCESS_INFORMATION pi;
            if (!TryCreateAppContainerProcess(
                appContainerSid,
                capabilitySidStrings,
                applicationName,
                commandLine,
                cwd,
                envBlock,
                flags,
                hStdIn,
                hStdOut,
                hStdErr,
                hPC,
                out pi,
                out win32Error,
                out message))
            {
                return false;
            }

            if (AssignProcessToJobObject(jobHandle, pi.hProcess))
            {
                hProcess = pi.hProcess;
                hThread = pi.hThread;
                childPid = pi.dwProcessId;
                return true;
            }

            int assignErr = Marshal.GetLastWin32Error();
            TerminateProcess(pi.hProcess, 1);
            CloseHandle(pi.hThread);
            CloseHandle(pi.hProcess);

            if (attempt == 0 && assignErr == ERROR_ACCESS_DENIED)
            {
                continue;
            }

            jobAssignmentSucceeded = false;
            win32Error = assignErr;
            message = "AssignProcessToJobObject failed: " + new Win32Exception(assignErr).Message;
            return false;
        }

        jobAssignmentSucceeded = false;
        win32Error = (int)ERROR_ACCESS_DENIED;
        message = "AssignProcessToJobObject failed after retry";
        return false;
    }

    private static bool TryCreateAppContainerProcess(
        IntPtr appContainerSid,
        List<string> capabilitySidStrings,
        string applicationName,
        string commandLine,
        string cwd,
        IntPtr envBlock,
        uint creationFlags,
        IntPtr hStdIn,
        IntPtr hStdOut,
        IntPtr hStdErr,
        IntPtr hPC,
        out PROCESS_INFORMATION pi,
        out int win32Error,
        out string message)
    {
        pi = new PROCESS_INFORMATION();
        win32Error = 0;
        message = null;

        var uniqueHandles = new List<IntPtr>(3);
        AddUniqueHandle(uniqueHandles, hStdIn);
        AddUniqueHandle(uniqueHandles, hStdOut);
        AddUniqueHandle(uniqueHandles, hStdErr);

        IntPtr attrList = IntPtr.Zero;
        IntPtr handleArrayPtr = IntPtr.Zero;
        IntPtr secCapPtr = IntPtr.Zero;
        IntPtr capArrayPtr = IntPtr.Zero;
        var convertedCapSids = new List<IntPtr>();
        bool attrListInitialized = false;

        try
        {
            // Convert requested network capability SIDs
            if (capabilitySidStrings != null && capabilitySidStrings.Count > 0)
            {
                for (int i = 0; i < capabilitySidStrings.Count; i++)
                {
                    IntPtr capSid;
                    if (!ConvertStringSidToSidW(capabilitySidStrings[i], out capSid) || capSid == IntPtr.Zero)
                    {
                        win32Error = Marshal.GetLastWin32Error();
                        message = "ConvertStringSidToSidW(" + capabilitySidStrings[i] + ") failed: " + new Win32Exception(win32Error).Message;
                        return false;
                    }
                    convertedCapSids.Add(capSid);
                }

                int itemSize = Marshal.SizeOf(typeof(SID_AND_ATTRIBUTES));
                capArrayPtr = Marshal.AllocHGlobal(itemSize * convertedCapSids.Count);
                for (int i = 0; i < convertedCapSids.Count; i++)
                {
                    SID_AND_ATTRIBUTES saa = new SID_AND_ATTRIBUTES();
                    saa.Sid = convertedCapSids[i];
                    saa.Attributes = SE_GROUP_ENABLED;
                    Marshal.StructureToPtr(saa, new IntPtr(capArrayPtr.ToInt64() + (long)i * itemSize), false);
                }
            }

            SECURITY_CAPABILITIES secCaps = new SECURITY_CAPABILITIES();
            secCaps.AppContainerSid = appContainerSid;
            secCaps.Capabilities = capArrayPtr;
            secCaps.CapabilityCount = (uint)convertedCapSids.Count;
            secCaps.Reserved = 0;

            int secCapSize = Marshal.SizeOf(typeof(SECURITY_CAPABILITIES));
            secCapPtr = Marshal.AllocHGlobal(secCapSize);
            Marshal.StructureToPtr(secCaps, secCapPtr, false);

            // 2 attributes: HANDLE_LIST + SECURITY_CAPABILITIES
            IntPtr attrListSize = IntPtr.Zero;
            InitializeProcThreadAttributeList(IntPtr.Zero, 2, 0, ref attrListSize);
            if (attrListSize == IntPtr.Zero)
            {
                win32Error = Marshal.GetLastWin32Error();
                message = "InitializeProcThreadAttributeList(size) failed: " + new Win32Exception(win32Error).Message;
                return false;
            }

            attrList = Marshal.AllocHGlobal(attrListSize);
            if (!InitializeProcThreadAttributeList(attrList, 2, 0, ref attrListSize))
            {
                win32Error = Marshal.GetLastWin32Error();
                message = "InitializeProcThreadAttributeList failed: " + new Win32Exception(win32Error).Message;
                return false;
            }
            attrListInitialized = true;

            if (hPC != IntPtr.Zero)
            {
                if (!UpdateProcThreadAttribute(
                    attrList,
                    0,
                    PROC_THREAD_ATTRIBUTE_PSEUDOCONSOLE,
                    hPC,
                    new IntPtr(IntPtr.Size),
                    IntPtr.Zero,
                    IntPtr.Zero))
                {
                    win32Error = Marshal.GetLastWin32Error();
                    message = "UpdateProcThreadAttribute(PSEUDOCONSOLE) failed: " + new Win32Exception(win32Error).Message;
                    return false;
                }
            }
            else
            {
                int ptrSize = IntPtr.Size;
                int arrayBytes = uniqueHandles.Count * ptrSize;
                handleArrayPtr = Marshal.AllocHGlobal(arrayBytes);
                for (int i = 0; i < uniqueHandles.Count; i++)
                {
                    Marshal.WriteIntPtr(handleArrayPtr, i * ptrSize, uniqueHandles[i]);
                }

                if (!UpdateProcThreadAttribute(
                    attrList,
                    0,
                    PROC_THREAD_ATTRIBUTE_HANDLE_LIST,
                    handleArrayPtr,
                    new IntPtr(arrayBytes),
                    IntPtr.Zero,
                    IntPtr.Zero))
                {
                    win32Error = Marshal.GetLastWin32Error();
                    message = "UpdateProcThreadAttribute(HANDLE_LIST) failed: " + new Win32Exception(win32Error).Message;
                    return false;
                }
            }

            if (!UpdateProcThreadAttribute(
                attrList,
                0,
                PROC_THREAD_ATTRIBUTE_SECURITY_CAPABILITIES,
                secCapPtr,
                new IntPtr(secCapSize),
                IntPtr.Zero,
                IntPtr.Zero))
            {
                win32Error = Marshal.GetLastWin32Error();
                message = "UpdateProcThreadAttribute(SECURITY_CAPABILITIES) failed: " + new Win32Exception(win32Error).Message;
                return false;
            }

            STARTUPINFOEX siEx = new STARTUPINFOEX();
            siEx.StartupInfo.cb = Marshal.SizeOf(typeof(STARTUPINFOEX));
            siEx.StartupInfo.dwFlags = STARTF_USESTDHANDLES;
            if (hPC == IntPtr.Zero)
            {
                siEx.StartupInfo.hStdInput = hStdIn;
                siEx.StartupInfo.hStdOutput = hStdOut;
                siEx.StartupInfo.hStdError = hStdErr;
            }
            else
            {
                // ConPTY standard: set STARTF_USESTDHANDLES with NULL handles so CreateProcess
                // binds the child's stdin/stdout/stderr directly to the pseudoconsole instead
                // of copying the runner's own redirected pipe handles.
                siEx.StartupInfo.hStdInput = IntPtr.Zero;
                siEx.StartupInfo.hStdOutput = IntPtr.Zero;
                siEx.StartupInfo.hStdError = IntPtr.Zero;
            }
            siEx.lpAttributeList = attrList;

            var cmdBuilder = new StringBuilder(commandLine);
            if (!CreateProcessW(
                applicationName,
                cmdBuilder,
                IntPtr.Zero,
                IntPtr.Zero,
                hPC == IntPtr.Zero,
                creationFlags,
                envBlock,
                cwd,
                ref siEx,
                out pi))
            {
                win32Error = Marshal.GetLastWin32Error();
                message = "CreateProcessW(AppContainer) failed: " + new Win32Exception(win32Error).Message;
                return false;
            }

            return true;
        }
        finally
        {
            if (attrListInitialized) DeleteProcThreadAttributeList(attrList);
            if (attrList != IntPtr.Zero) Marshal.FreeHGlobal(attrList);
            if (handleArrayPtr != IntPtr.Zero) Marshal.FreeHGlobal(handleArrayPtr);
            if (secCapPtr != IntPtr.Zero) Marshal.FreeHGlobal(secCapPtr);
            if (capArrayPtr != IntPtr.Zero) Marshal.FreeHGlobal(capArrayPtr);
            for (int i = 0; i < convertedCapSids.Count; i++)
            {
                if (convertedCapSids[i] != IntPtr.Zero) LocalFree(convertedCapSids[i]);
            }
        }
    }

    #endregion

    #region Low IL Restricted Token & Job Object Helpers

    private static bool TryCreateLowIntegrityRestrictedToken(
        out IntPtr restrictedToken,
        out string actualIntegritySid,
        out int win32Error,
        out string message)
    {
        restrictedToken = IntPtr.Zero;
        actualIntegritySid = null;
        win32Error = 0;
        message = null;

        IntPtr currentToken = IntPtr.Zero;
        IntPtr lowSid = IntPtr.Zero;
        IntPtr labelBuffer = IntPtr.Zero;
        try
        {
            if (!OpenProcessToken(
                GetCurrentProcess(),
                TOKEN_DUPLICATE | TOKEN_QUERY | TOKEN_ASSIGN_PRIMARY | TOKEN_ADJUST_DEFAULT,
                out currentToken))
            {
                win32Error = Marshal.GetLastWin32Error();
                message = "OpenProcessToken failed: " + new Win32Exception(win32Error).Message;
                return false;
            }

            if (!CreateRestrictedToken(
                currentToken,
                DISABLE_MAX_PRIVILEGE | LUA_TOKEN,
                0,
                IntPtr.Zero,
                0,
                IntPtr.Zero,
                0,
                IntPtr.Zero,
                out restrictedToken))
            {
                win32Error = Marshal.GetLastWin32Error();
                message = "CreateRestrictedToken failed: " + new Win32Exception(win32Error).Message;
                return false;
            }

            if (!ConvertStringSidToSidW(LOW_INTEGRITY_SID, out lowSid) || lowSid == IntPtr.Zero)
            {
                win32Error = Marshal.GetLastWin32Error();
                message = "ConvertStringSidToSidW failed: " + new Win32Exception(win32Error).Message;
                SafeCloseHandle(ref restrictedToken);
                return false;
            }

            int sidLen = (int)GetLengthSid(lowSid);
            int structSize = Marshal.SizeOf(typeof(TOKEN_MANDATORY_LABEL));
            int totalSize = structSize + sidLen;
            labelBuffer = Marshal.AllocHGlobal(totalSize);

            IntPtr sidTarget = new IntPtr(labelBuffer.ToInt64() + structSize);
            byte[] sidBytes = new byte[sidLen];
            Marshal.Copy(lowSid, sidBytes, 0, sidLen);
            Marshal.Copy(sidBytes, 0, sidTarget, sidLen);

            TOKEN_MANDATORY_LABEL tml = new TOKEN_MANDATORY_LABEL();
            tml.Label.Sid = sidTarget;
            tml.Label.Attributes = SE_GROUP_INTEGRITY;
            Marshal.StructureToPtr(tml, labelBuffer, false);

            if (!SetTokenInformation(restrictedToken, TokenIntegrityLevel, labelBuffer, (uint)totalSize))
            {
                win32Error = Marshal.GetLastWin32Error();
                message = "SetTokenInformation(TokenIntegrityLevel) failed: " + new Win32Exception(win32Error).Message;
                SafeCloseHandle(ref restrictedToken);
                return false;
            }

            if (!TryFixRestrictedTokenOwnerAndDefaultDacl(restrictedToken, out win32Error, out message))
            {
                SafeCloseHandle(ref restrictedToken);
                return false;
            }

            if (!TryQueryTokenIntegritySid(restrictedToken, out actualIntegritySid, out win32Error, out message))
            {
                SafeCloseHandle(ref restrictedToken);
                return false;
            }

            return true;
        }
        finally
        {
            if (labelBuffer != IntPtr.Zero) Marshal.FreeHGlobal(labelBuffer);
            if (lowSid != IntPtr.Zero) LocalFree(lowSid);
            SafeCloseHandle(ref currentToken);
        }
    }

    private static bool TryFixRestrictedTokenOwnerAndDefaultDacl(
        IntPtr restrictedToken,
        out int win32Error,
        out string message)
    {
        win32Error = 0;
        message = null;

        uint userBufLen = 0;
        GetTokenInformation(restrictedToken, TokenUser, IntPtr.Zero, 0, out userBufLen);
        if (userBufLen == 0)
        {
            win32Error = Marshal.GetLastWin32Error();
            message = "GetTokenInformation(TokenUser size) failed: " + new Win32Exception(win32Error).Message;
            return false;
        }

        IntPtr userBuf = Marshal.AllocHGlobal((int)userBufLen);
        IntPtr userSidStrPtr = IntPtr.Zero;
        IntPtr sdPtr = IntPtr.Zero;
        IntPtr ownerBuf = IntPtr.Zero;
        IntPtr defaultDaclBuf = IntPtr.Zero;
        try
        {
            if (!GetTokenInformation(restrictedToken, TokenUser, userBuf, userBufLen, out userBufLen))
            {
                win32Error = Marshal.GetLastWin32Error();
                message = "GetTokenInformation(TokenUser) failed: " + new Win32Exception(win32Error).Message;
                return false;
            }

            TOKEN_USER tokenUser = (TOKEN_USER)Marshal.PtrToStructure(userBuf, typeof(TOKEN_USER));
            IntPtr userSid = tokenUser.User.Sid;

            if (!ConvertSidToStringSidW(userSid, out userSidStrPtr) || userSidStrPtr == IntPtr.Zero)
            {
                win32Error = Marshal.GetLastWin32Error();
                message = "ConvertSidToStringSidW(TokenUser) failed: " + new Win32Exception(win32Error).Message;
                return false;
            }
            string userSidStr = Marshal.PtrToStringUni(userSidStrPtr);

            int userSidLen = (int)GetLengthSid(userSid);
            int ownerStructSize = Marshal.SizeOf(typeof(TOKEN_OWNER));
            int ownerTotalSize = ownerStructSize + userSidLen;
            ownerBuf = Marshal.AllocHGlobal(ownerTotalSize);
            IntPtr ownerSidTarget = new IntPtr(ownerBuf.ToInt64() + ownerStructSize);
            byte[] sidBytes = new byte[userSidLen];
            Marshal.Copy(userSid, sidBytes, 0, userSidLen);
            Marshal.Copy(sidBytes, 0, ownerSidTarget, userSidLen);
            TOKEN_OWNER owner = new TOKEN_OWNER();
            owner.Owner = ownerSidTarget;
            Marshal.StructureToPtr(owner, ownerBuf, false);

            SetTokenInformation(restrictedToken, TokenOwner, ownerBuf, (uint)ownerTotalSize);

            string daclSddl = "D:(A;;GA;;;" + userSidStr + ")(A;;GA;;;SY)";
            uint sdSize;
            if (!ConvertStringSecurityDescriptorToSecurityDescriptorW(daclSddl, SDDL_REVISION_1, out sdPtr, out sdSize))
            {
                win32Error = Marshal.GetLastWin32Error();
                message = "ConvertStringSecurityDescriptorToSecurityDescriptorW(DefaultDacl) failed: " + new Win32Exception(win32Error).Message;
                return false;
            }

            bool daclPresent;
            IntPtr pDacl;
            bool daclDefaulted;
            if (!GetSecurityDescriptorDacl(sdPtr, out daclPresent, out pDacl, out daclDefaulted) || !daclPresent || pDacl == IntPtr.Zero)
            {
                win32Error = Marshal.GetLastWin32Error();
                message = "GetSecurityDescriptorDacl failed";
                return false;
            }

            TOKEN_DEFAULT_DACL defaultDacl = new TOKEN_DEFAULT_DACL();
            defaultDacl.DefaultDacl = pDacl;
            int daclStructSize = Marshal.SizeOf(typeof(TOKEN_DEFAULT_DACL));
            defaultDaclBuf = Marshal.AllocHGlobal(daclStructSize);
            Marshal.StructureToPtr(defaultDacl, defaultDaclBuf, false);

            if (!SetTokenInformation(restrictedToken, TokenDefaultDacl, defaultDaclBuf, (uint)daclStructSize))
            {
                win32Error = Marshal.GetLastWin32Error();
                message = "SetTokenInformation(TokenDefaultDacl) failed: " + new Win32Exception(win32Error).Message;
                return false;
            }

            return true;
        }
        finally
        {
            if (defaultDaclBuf != IntPtr.Zero) Marshal.FreeHGlobal(defaultDaclBuf);
            if (ownerBuf != IntPtr.Zero) Marshal.FreeHGlobal(ownerBuf);
            if (sdPtr != IntPtr.Zero) LocalFree(sdPtr);
            if (userSidStrPtr != IntPtr.Zero) LocalFree(userSidStrPtr);
            Marshal.FreeHGlobal(userBuf);
        }
    }

    private static bool TryQueryTokenIntegritySid(
        IntPtr tokenHandle,
        out string sidString,
        out int win32Error,
        out string message)
    {
        sidString = null;
        win32Error = 0;
        message = null;

        uint returnLength = 0;
        GetTokenInformation(tokenHandle, TokenIntegrityLevel, IntPtr.Zero, 0, out returnLength);
        if (returnLength == 0)
        {
            win32Error = Marshal.GetLastWin32Error();
            message = "GetTokenInformation(size) failed: " + new Win32Exception(win32Error).Message;
            return false;
        }

        IntPtr buffer = Marshal.AllocHGlobal((int)returnLength);
        IntPtr sidStrPtr = IntPtr.Zero;
        try
        {
            if (!GetTokenInformation(tokenHandle, TokenIntegrityLevel, buffer, returnLength, out returnLength))
            {
                win32Error = Marshal.GetLastWin32Error();
                message = "GetTokenInformation(TokenIntegrityLevel) failed: " + new Win32Exception(win32Error).Message;
                return false;
            }

            TOKEN_MANDATORY_LABEL label = (TOKEN_MANDATORY_LABEL)Marshal.PtrToStructure(buffer, typeof(TOKEN_MANDATORY_LABEL));
            if (!ConvertSidToStringSidW(label.Label.Sid, out sidStrPtr) || sidStrPtr == IntPtr.Zero)
            {
                win32Error = Marshal.GetLastWin32Error();
                message = "ConvertSidToStringSidW failed: " + new Win32Exception(win32Error).Message;
                return false;
            }

            sidString = Marshal.PtrToStringUni(sidStrPtr);
            return true;
        }
        finally
        {
            if (sidStrPtr != IntPtr.Zero) LocalFree(sidStrPtr);
            Marshal.FreeHGlobal(buffer);
        }
    }

    private static bool TryCreateHardenedJobObject(
        int maxProcesses,
        int maxMemoryMb,
        out IntPtr jobHandle,
        out int win32Error,
        out string message)
    {
        jobHandle = IntPtr.Zero;
        win32Error = 0;
        message = null;

        jobHandle = CreateJobObjectW(IntPtr.Zero, null);
        if (jobHandle == IntPtr.Zero)
        {
            win32Error = Marshal.GetLastWin32Error();
            message = "CreateJobObjectW failed: " + new Win32Exception(win32Error).Message;
            return false;
        }

        JOBOBJECT_EXTENDED_LIMIT_INFORMATION extInfo = new JOBOBJECT_EXTENDED_LIMIT_INFORMATION();
        uint limitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
            | JOB_OBJECT_LIMIT_DIE_ON_UNHANDLED_EXCEPTION
            | JOB_OBJECT_LIMIT_ACTIVE_PROCESS;
        extInfo.BasicLimitInformation.ActiveProcessLimit = (uint)maxProcesses;
        if (maxMemoryMb > 0)
        {
            limitFlags |= JOB_OBJECT_LIMIT_JOB_MEMORY;
            extInfo.JobMemoryLimit = new UIntPtr((ulong)maxMemoryMb * 1024UL * 1024UL);
        }
        extInfo.BasicLimitInformation.LimitFlags = limitFlags;

        int extSize = Marshal.SizeOf(typeof(JOBOBJECT_EXTENDED_LIMIT_INFORMATION));
        IntPtr extPtr = Marshal.AllocHGlobal(extSize);
        try
        {
            Marshal.StructureToPtr(extInfo, extPtr, false);
            if (!SetInformationJobObject(jobHandle, JobObjectExtendedLimitInformation, extPtr, (uint)extSize))
            {
                win32Error = Marshal.GetLastWin32Error();
                message = "SetInformationJobObject(ExtendedLimit) failed: " + new Win32Exception(win32Error).Message;
                SafeCloseHandle(ref jobHandle);
                return false;
            }
        }
        finally
        {
            Marshal.FreeHGlobal(extPtr);
        }

        JOBOBJECT_BASIC_UI_RESTRICTIONS uiInfo = new JOBOBJECT_BASIC_UI_RESTRICTIONS();
        uiInfo.UIRestrictionsClass = JOB_OBJECT_UILIMIT_ALL;
        int uiSize = Marshal.SizeOf(typeof(JOBOBJECT_BASIC_UI_RESTRICTIONS));
        IntPtr uiPtr = Marshal.AllocHGlobal(uiSize);
        try
        {
            Marshal.StructureToPtr(uiInfo, uiPtr, false);
            if (!SetInformationJobObject(jobHandle, JobObjectBasicUIRestrictions, uiPtr, (uint)uiSize))
            {
                win32Error = Marshal.GetLastWin32Error();
                message = "SetInformationJobObject(BasicUIRestrictions) failed: " + new Win32Exception(win32Error).Message;
                SafeCloseHandle(ref jobHandle);
                return false;
            }
        }
        finally
        {
            Marshal.FreeHGlobal(uiPtr);
        }

        return true;
    }

    private static bool TryPrepareSandboxTempDir(
        string requestedDir,
        out string ownedTempDir,
        out int win32Error,
        out string message)
    {
        ownedTempDir = null;
        win32Error = 0;
        message = null;

        IntPtr securityDescriptor = IntPtr.Zero;
        try
        {
            string fullRequested = Path.GetFullPath(requestedDir);
            if (Directory.Exists(fullRequested))
            {
                ownedTempDir = Path.Combine(fullRequested, "aether-sbx-" + Guid.NewGuid().ToString("N"));
            }
            else
            {
                ownedTempDir = fullRequested;
            }

            Directory.CreateDirectory(ownedTempDir);

            uint sdSize;
            if (!ConvertStringSecurityDescriptorToSecurityDescriptorW(
                LOW_INTEGRITY_DIR_SDDL,
                SDDL_REVISION_1,
                out securityDescriptor,
                out sdSize))
            {
                win32Error = Marshal.GetLastWin32Error();
                message = "ConvertStringSecurityDescriptorToSecurityDescriptorW failed: " + new Win32Exception(win32Error).Message;
                CleanupOwnedTempDir(ownedTempDir);
                ownedTempDir = null;
                return false;
            }

            bool saclPresent;
            IntPtr pSacl;
            bool saclDefaulted;
            if (!GetSecurityDescriptorSacl(securityDescriptor, out saclPresent, out pSacl, out saclDefaulted) || !saclPresent)
            {
                win32Error = Marshal.GetLastWin32Error();
                message = "GetSecurityDescriptorSacl failed";
                CleanupOwnedTempDir(ownedTempDir);
                ownedTempDir = null;
                return false;
            }

            uint status = SetNamedSecurityInfoW(
                ownedTempDir,
                SE_FILE_OBJECT,
                LABEL_SECURITY_INFORMATION,
                IntPtr.Zero,
                IntPtr.Zero,
                IntPtr.Zero,
                pSacl);
            if (status != 0)
            {
                win32Error = unchecked((int)status);
                message = "SetNamedSecurityInfoW(Low IL) failed: " + new Win32Exception(win32Error).Message;
                CleanupOwnedTempDir(ownedTempDir);
                ownedTempDir = null;
                return false;
            }

            return true;
        }
        catch (Exception ex)
        {
            win32Error = 1;
            message = ex.Message;
            CleanupOwnedTempDir(ownedTempDir);
            ownedTempDir = null;
            return false;
        }
        finally
        {
            if (securityDescriptor != IntPtr.Zero) LocalFree(securityDescriptor);
        }
    }

    private static string BuildGitCeilingDirectories(string cwd, List<string> rwDirs)
    {
        var ceilings = new List<string>();
        var seen = new HashSet<string>(StringComparer.OrdinalIgnoreCase);

        string existing = Environment.GetEnvironmentVariable("GIT_CEILING_DIRECTORIES");
        if (!string.IsNullOrEmpty(existing))
        {
            string[] parts = existing.Split(';');
            for (int i = 0; i < parts.Length; i++)
            {
                string p = parts[i].Trim();
                if (!string.IsNullOrEmpty(p) && seen.Add(p)) ceilings.Add(p);
            }
        }

        Action<string> addParent = delegate(string dir)
        {
            if (string.IsNullOrEmpty(dir)) return;
            try
            {
                string full = Path.GetFullPath(dir).TrimEnd('\\', '/');
                string parent = Path.GetDirectoryName(full);
                if (!string.IsNullOrEmpty(parent) && seen.Add(parent))
                {
                    ceilings.Add(parent);
                }
            }
            catch { }
        };

        for (int i = 0; i < rwDirs.Count; i++) addParent(rwDirs[i]);
        addParent(cwd);

        return string.Join(";", ceilings.ToArray());
    }

    private static List<string> BuildGitSafeDirectories(string cwd, List<string> rwDirs)
    {
        var dirs = new List<string>();
        var seen = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        Action<string> addDir = delegate(string raw)
        {
            if (string.IsNullOrEmpty(raw)) return;
            try
            {
                string full = Path.GetFullPath(raw).TrimEnd('\\', '/').Replace('\\', '/');
                if (!string.IsNullOrEmpty(full) && seen.Add(full)) dirs.Add(full);
            }
            catch { }
        };
        addDir(cwd);
        for (int i = 0; i < rwDirs.Count; i++) addDir(rwDirs[i]);
        return dirs;
    }

    private static IntPtr BuildUnicodeEnvironmentBlockWithTemp(string tempDir)
    {
        return BuildUnicodeEnvironmentBlockWithOverrides(tempDir, null, null);
    }

    private static IntPtr BuildUnicodeEnvironmentBlockWithOverrides(string tempDir, string gitCeilingDirs, List<string> gitSafeDirs)
    {
        var entries = new SortedDictionary<string, string>(StringComparer.OrdinalIgnoreCase);
        foreach (DictionaryEntry de in Environment.GetEnvironmentVariables())
        {
            string key = de.Key as string;
            string val = de.Value as string;
            if (!string.IsNullOrEmpty(key) && val != null)
            {
                entries[key] = val;
            }
        }
        if (!string.IsNullOrEmpty(tempDir))
        {
            entries["TEMP"] = tempDir;
            entries["TMP"] = tempDir;
        }
        if (!string.IsNullOrEmpty(gitCeilingDirs))
        {
            entries["GIT_CEILING_DIRECTORIES"] = gitCeilingDirs;
        }
        if (gitSafeDirs != null && gitSafeDirs.Count > 0)
        {
            int count = 0;
            string existingCount;
            if (entries.TryGetValue("GIT_CONFIG_COUNT", out existingCount))
            {
                int parsed;
                if (int.TryParse(existingCount, out parsed) && parsed > 0) count = parsed;
            }
            for (int i = 0; i < gitSafeDirs.Count; i++)
            {
                entries["GIT_CONFIG_KEY_" + count] = "safe.directory";
                entries["GIT_CONFIG_VALUE_" + count] = gitSafeDirs[i];
                count++;
            }
            entries["GIT_CONFIG_COUNT"] = count.ToString();
        }

        var sb = new StringBuilder();
        foreach (KeyValuePair<string, string> kv in entries)
        {
            sb.Append(kv.Key);
            sb.Append('=');
            sb.Append(kv.Value);
            sb.Append('\0');
        }
        sb.Append('\0');

        byte[] bytes = Encoding.Unicode.GetBytes(sb.ToString());
        IntPtr ptr = Marshal.AllocHGlobal(bytes.Length);
        Marshal.Copy(bytes, 0, ptr, bytes.Length);
        return ptr;
    }

    private static bool TryPrepareInheritableStdHandles(
        bool pipeStdin,
        out IntPtr hStdIn,
        out IntPtr hStdOut,
        out IntPtr hStdErr,
        out int win32Error,
        out string message)
    {
        hStdIn = IntPtr.Zero;
        hStdOut = IntPtr.Zero;
        hStdErr = IntPtr.Zero;
        win32Error = 0;
        message = null;

        if (pipeStdin)
        {
            if (!TryDuplicateStdHandle(STD_INPUT_HANDLE, false, out hStdIn, out win32Error, out message))
            {
                return false;
            }
        }
        else
        {
            if (!TryOpenInheritableNullHandle(false, out hStdIn, out win32Error, out message))
            {
                return false;
            }
        }

        if (!TryDuplicateStdHandle(STD_OUTPUT_HANDLE, true, out hStdOut, out win32Error, out message))
        {
            SafeCloseHandle(ref hStdIn);
            return false;
        }

        if (!TryDuplicateStdHandle(STD_ERROR_HANDLE, true, out hStdErr, out win32Error, out message))
        {
            SafeCloseHandle(ref hStdIn);
            SafeCloseHandle(ref hStdOut);
            return false;
        }

        return true;
    }

    private static bool TryDuplicateStdHandle(
        int stdHandleId,
        bool forWrite,
        out IntPtr duplicated,
        out int win32Error,
        out string message)
    {
        duplicated = IntPtr.Zero;
        win32Error = 0;
        message = null;

        IntPtr current = GetStdHandle(stdHandleId);
        if (current == IntPtr.Zero || current == INVALID_HANDLE_VALUE)
        {
            return TryOpenInheritableNullHandle(forWrite, out duplicated, out win32Error, out message);
        }

        IntPtr self = GetCurrentProcess();
        if (!DuplicateHandle(self, current, self, out duplicated, 0, true, DUPLICATE_SAME_ACCESS))
        {
            return TryOpenInheritableNullHandle(forWrite, out duplicated, out win32Error, out message);
        }

        return true;
    }

    private static bool TryOpenInheritableNullHandle(
        bool forWrite,
        out IntPtr handle,
        out int win32Error,
        out string message)
    {
        win32Error = 0;
        message = null;
        SECURITY_ATTRIBUTES sa = new SECURITY_ATTRIBUTES();
        sa.nLength = Marshal.SizeOf(typeof(SECURITY_ATTRIBUTES));
        sa.bInheritHandle = true;
        sa.lpSecurityDescriptor = IntPtr.Zero;

        handle = CreateFileW(
            "NUL",
            forWrite ? GENERIC_WRITE : GENERIC_READ,
            FILE_SHARE_READ | FILE_SHARE_WRITE,
            ref sa,
            OPEN_EXISTING,
            FILE_ATTRIBUTE_NORMAL,
            IntPtr.Zero);

        if (handle == IntPtr.Zero || handle == INVALID_HANDLE_VALUE)
        {
            handle = IntPtr.Zero;
            win32Error = Marshal.GetLastWin32Error();
            message = "CreateFileW(NUL) failed: " + new Win32Exception(win32Error).Message;
            return false;
        }

        return true;
    }

    private static bool TrySpawnSuspendedAndAssignJob(
        IntPtr restrictedToken,
        IntPtr jobHandle,
        string applicationName,
        string commandLine,
        string cwd,
        IntPtr envBlock,
        IntPtr hStdIn,
        IntPtr hStdOut,
        IntPtr hStdErr,
        IntPtr hPC,
        out IntPtr hProcess,
        out IntPtr hThread,
        out uint childPid,
        out bool jobAssignmentSucceeded,
        out int win32Error,
        out string message)
    {
        hProcess = IntPtr.Zero;
        hThread = IntPtr.Zero;
        childPid = 0;
        jobAssignmentSucceeded = true;
        win32Error = 0;
        message = null;

        uint baseFlags = CREATE_SUSPENDED | EXTENDED_STARTUPINFO_PRESENT;
        if (hPC == IntPtr.Zero)
        {
            baseFlags |= CREATE_NO_WINDOW;
        }
        if (envBlock != IntPtr.Zero)
        {
            baseFlags |= CREATE_UNICODE_ENVIRONMENT;
        }

        for (int attempt = 0; attempt < 2; attempt++)
        {
            uint flags = attempt == 0 ? baseFlags : (baseFlags | CREATE_BREAKAWAY_FROM_JOB);
            PROCESS_INFORMATION pi;
            if (!TryCreateProcessWithHandleList(
                restrictedToken,
                applicationName,
                commandLine,
                cwd,
                envBlock,
                flags,
                hStdIn,
                hStdOut,
                hStdErr,
                hPC,
                out pi,
                out win32Error,
                out message))
            {
                return false;
            }

            if (AssignProcessToJobObject(jobHandle, pi.hProcess))
            {
                hProcess = pi.hProcess;
                hThread = pi.hThread;
                childPid = pi.dwProcessId;
                return true;
            }

            int assignErr = Marshal.GetLastWin32Error();
            TerminateProcess(pi.hProcess, 1);
            CloseHandle(pi.hThread);
            CloseHandle(pi.hProcess);

            if (attempt == 0 && assignErr == ERROR_ACCESS_DENIED)
            {
                continue;
            }

            jobAssignmentSucceeded = false;
            win32Error = assignErr;
            message = "AssignProcessToJobObject failed: " + new Win32Exception(assignErr).Message;
            return false;
        }

        jobAssignmentSucceeded = false;
        win32Error = (int)ERROR_ACCESS_DENIED;
        message = "AssignProcessToJobObject failed after retry";
        return false;
    }

    private static bool TryCreateProcessWithHandleList(
        IntPtr restrictedToken,
        string applicationName,
        string commandLine,
        string cwd,
        IntPtr envBlock,
        uint creationFlags,
        IntPtr hStdIn,
        IntPtr hStdOut,
        IntPtr hStdErr,
        IntPtr hPC,
        out PROCESS_INFORMATION pi,
        out int win32Error,
        out string message)
    {
        pi = new PROCESS_INFORMATION();
        win32Error = 0;
        message = null;

        var uniqueHandles = new List<IntPtr>(3);
        AddUniqueHandle(uniqueHandles, hStdIn);
        AddUniqueHandle(uniqueHandles, hStdOut);
        AddUniqueHandle(uniqueHandles, hStdErr);

        IntPtr attrList = IntPtr.Zero;
        IntPtr handleArrayPtr = IntPtr.Zero;
        bool attrListInitialized = false;
        try
        {
            IntPtr attrListSize = IntPtr.Zero;
            InitializeProcThreadAttributeList(IntPtr.Zero, 1, 0, ref attrListSize);
            if (attrListSize == IntPtr.Zero)
            {
                win32Error = Marshal.GetLastWin32Error();
                message = "InitializeProcThreadAttributeList(size) failed: " + new Win32Exception(win32Error).Message;
                return false;
            }

            attrList = Marshal.AllocHGlobal(attrListSize);
            if (!InitializeProcThreadAttributeList(attrList, 1, 0, ref attrListSize))
            {
                win32Error = Marshal.GetLastWin32Error();
                message = "InitializeProcThreadAttributeList failed: " + new Win32Exception(win32Error).Message;
                return false;
            }
            attrListInitialized = true;

            if (hPC != IntPtr.Zero)
            {
                if (!UpdateProcThreadAttribute(
                    attrList,
                    0,
                    PROC_THREAD_ATTRIBUTE_PSEUDOCONSOLE,
                    hPC,
                    new IntPtr(IntPtr.Size),
                    IntPtr.Zero,
                    IntPtr.Zero))
                {
                    win32Error = Marshal.GetLastWin32Error();
                    message = "UpdateProcThreadAttribute(PSEUDOCONSOLE) failed: " + new Win32Exception(win32Error).Message;
                    return false;
                }
            }
            else
            {
                int ptrSize = IntPtr.Size;
                int arrayBytes = uniqueHandles.Count * ptrSize;
                handleArrayPtr = Marshal.AllocHGlobal(arrayBytes);
                for (int i = 0; i < uniqueHandles.Count; i++)
                {
                    Marshal.WriteIntPtr(handleArrayPtr, i * ptrSize, uniqueHandles[i]);
                }

                if (!UpdateProcThreadAttribute(
                    attrList,
                    0,
                    PROC_THREAD_ATTRIBUTE_HANDLE_LIST,
                    handleArrayPtr,
                    new IntPtr(arrayBytes),
                    IntPtr.Zero,
                    IntPtr.Zero))
                {
                    win32Error = Marshal.GetLastWin32Error();
                    message = "UpdateProcThreadAttribute(HANDLE_LIST) failed: " + new Win32Exception(win32Error).Message;
                    return false;
                }
            }

            STARTUPINFOEX siEx = new STARTUPINFOEX();
            siEx.StartupInfo.cb = Marshal.SizeOf(typeof(STARTUPINFOEX));
            siEx.StartupInfo.dwFlags = STARTF_USESTDHANDLES;
            if (hPC == IntPtr.Zero)
            {
                siEx.StartupInfo.hStdInput = hStdIn;
                siEx.StartupInfo.hStdOutput = hStdOut;
                siEx.StartupInfo.hStdError = hStdErr;
            }
            else
            {
                siEx.StartupInfo.hStdInput = IntPtr.Zero;
                siEx.StartupInfo.hStdOutput = IntPtr.Zero;
                siEx.StartupInfo.hStdError = IntPtr.Zero;
            }
            siEx.lpAttributeList = attrList;

            var cmdBuilder = new StringBuilder(commandLine);
            if (!CreateProcessAsUserW(
                restrictedToken,
                applicationName,
                cmdBuilder,
                IntPtr.Zero,
                IntPtr.Zero,
                hPC == IntPtr.Zero,
                creationFlags,
                envBlock,
                cwd,
                ref siEx,
                out pi))
            {
                win32Error = Marshal.GetLastWin32Error();
                message = "CreateProcessAsUserW failed: " + new Win32Exception(win32Error).Message;
                return false;
            }

            return true;
        }
        finally
        {
            if (attrListInitialized) DeleteProcThreadAttributeList(attrList);
            if (attrList != IntPtr.Zero) Marshal.FreeHGlobal(attrList);
            if (handleArrayPtr != IntPtr.Zero) Marshal.FreeHGlobal(handleArrayPtr);
        }
    }

    #endregion

    #region Common Utilities

    private static void AddUniqueHandle(List<IntPtr> list, IntPtr handle)
    {
        if (handle == IntPtr.Zero || handle == INVALID_HANDLE_VALUE) return;
        for (int i = 0; i < list.Count; i++)
        {
            if (list[i] == handle) return;
        }
        list.Add(handle);
    }

    private static string ResolveApplicationName(string cmd)
    {
        try
        {
            if (Path.IsPathRooted(cmd) && File.Exists(cmd))
            {
                return cmd;
            }
        }
        catch
        {
            // Let CreateProcess resolve via PATH / report Win32 error.
        }
        return null;
    }

    private static string BuildCommandLine(string cmd, List<string> args, bool verbatimArgs)
    {
        var sb = new StringBuilder();
        if (verbatimArgs)
        {
            bool needsQuote = cmd.Length == 0 || ((cmd.IndexOf(' ') >= 0 || cmd.IndexOf('\t') >= 0) && !(cmd.StartsWith("\"") && cmd.EndsWith("\"")));
            sb.Append(needsQuote ? QuoteWindowsArg(cmd) : cmd);
            for (int i = 0; i < args.Count; i++)
            {
                sb.Append(' ');
                sb.Append(args[i]);
            }
            return sb.ToString();
        }

        sb.Append(QuoteWindowsArg(cmd));
        for (int i = 0; i < args.Count; i++)
        {
            sb.Append(' ');
            sb.Append(QuoteWindowsArg(args[i]));
        }
        return sb.ToString();
    }

    private static string QuoteWindowsArg(string value)
    {
        if (string.IsNullOrEmpty(value)) return "\"\"";
        bool needsQuotes = false;
        for (int i = 0; i < value.Length; i++)
        {
            char c = value[i];
            if (char.IsWhiteSpace(c) || c == '"')
            {
                needsQuotes = true;
                break;
            }
        }
        if (!needsQuotes) return value;

        var sb = new StringBuilder();
        sb.Append('"');
        int backslashes = 0;
        for (int i = 0; i < value.Length; i++)
        {
            char c = value[i];
            if (c == '\\')
            {
                backslashes++;
            }
            else if (c == '"')
            {
                sb.Append('\\', backslashes * 2 + 1);
                sb.Append('"');
                backslashes = 0;
            }
            else
            {
                if (backslashes > 0)
                {
                    sb.Append('\\', backslashes);
                    backslashes = 0;
                }
                sb.Append(c);
            }
        }
        if (backslashes > 0)
        {
            sb.Append('\\', backslashes * 2);
        }
        sb.Append('"');
        return sb.ToString();
    }

    private static void ReportSpawnError(ControlPipeSession control, int protocolVersion, int win32Error, string message)
    {
        if (control == null) return;
        string json = "{"
            + "\"type\":\"spawn_error\","
            + "\"protocolVersion\":" + protocolVersion + ","
            + "\"win32Error\":" + win32Error + ","
            + "\"message\":\"" + EscapeJson(message ?? string.Empty) + "\""
            + "}";
        control.WriteLine(json);
    }

    private static string EscapeJson(string input)
    {
        if (string.IsNullOrEmpty(input)) return string.Empty;
        var sb = new StringBuilder(input.Length + 8);
        for (int i = 0; i < input.Length; i++)
        {
            char c = input[i];
            switch (c)
            {
                case '\\': sb.Append("\\\\"); break;
                case '"': sb.Append("\\\""); break;
                case '\r': sb.Append("\\r"); break;
                case '\n': sb.Append("\\n"); break;
                case '\t': sb.Append("\\t"); break;
                default:
                    if (c < 0x20)
                    {
                        sb.Append("\\u");
                        sb.Append(((int)c).ToString("x4"));
                    }
                    else
                    {
                        sb.Append(c);
                    }
                    break;
            }
        }
        return sb.ToString();
    }

    private static void CleanupOwnedTempDir(string dir)
    {
        if (string.IsNullOrEmpty(dir)) return;
        try
        {
            if (Directory.Exists(dir))
            {
                Directory.Delete(dir, true);
            }
        }
        catch
        {
            // Best-effort cleanup on exit.
        }
    }

    private static void SafeCloseHandle(ref IntPtr handle)
    {
        if (handle != IntPtr.Zero && handle != INVALID_HANDLE_VALUE)
        {
            CloseHandle(handle);
            handle = IntPtr.Zero;
        }
    }

    #endregion

    #region Win32 Structs & P/Invoke

    [StructLayout(LayoutKind.Sequential)]
    private struct SID_AND_ATTRIBUTES
    {
        public IntPtr Sid;
        public uint Attributes;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct SECURITY_CAPABILITIES
    {
        public IntPtr AppContainerSid;
        public IntPtr Capabilities;
        public uint CapabilityCount;
        public uint Reserved;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct TOKEN_MANDATORY_LABEL
    {
        public SID_AND_ATTRIBUTES Label;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct TOKEN_USER
    {
        public SID_AND_ATTRIBUTES User;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct TOKEN_OWNER
    {
        public IntPtr Owner;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct TOKEN_DEFAULT_DACL
    {
        public IntPtr DefaultDacl;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct TRUSTEE
    {
        public IntPtr pMultipleTrustee;
        public int MultipleTrusteeOperation;
        public int TrusteeForm;
        public int TrusteeType;
        public IntPtr ptstrName;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct EXPLICIT_ACCESS
    {
        public uint grfAccessPermissions;
        public int grfAccessMode;
        public uint grfInheritance;
        public TRUSTEE Trustee;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct ACL_SIZE_INFORMATION
    {
        public uint AceCount;
        public uint AclBytesInUse;
        public uint AclBytesFree;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct ACE_HEADER
    {
        public byte AceType;
        public byte AceFlags;
        public ushort AceSize;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct SECURITY_ATTRIBUTES
    {
        public int nLength;
        public IntPtr lpSecurityDescriptor;
        [MarshalAs(UnmanagedType.Bool)]
        public bool bInheritHandle;
    }

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    private struct STARTUPINFO
    {
        public int cb;
        public IntPtr lpReserved;
        public IntPtr lpDesktop;
        public IntPtr lpTitle;
        public uint dwX;
        public uint dwY;
        public uint dwXSize;
        public uint dwYSize;
        public uint dwXCountChars;
        public uint dwYCountChars;
        public uint dwFillAttribute;
        public uint dwFlags;
        public ushort wShowWindow;
        public ushort cbReserved2;
        public IntPtr lpReserved2;
        public IntPtr hStdInput;
        public IntPtr hStdOutput;
        public IntPtr hStdError;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct STARTUPINFOEX
    {
        public STARTUPINFO StartupInfo;
        public IntPtr lpAttributeList;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct PROCESS_INFORMATION
    {
        public IntPtr hProcess;
        public IntPtr hThread;
        public uint dwProcessId;
        public uint dwThreadId;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct JOBOBJECT_BASIC_ACCOUNTING_INFORMATION
    {
        public long TotalUserTime;
        public long TotalKernelTime;
        public long ThisPeriodTotalUserTime;
        public long ThisPeriodTotalKernelTime;
        public uint TotalPageFaultCount;
        public uint TotalProcesses;
        public uint ActiveProcesses;
        public uint TotalTerminatedProcesses;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct JOBOBJECT_BASIC_LIMIT_INFORMATION
    {
        public long PerProcessUserTimeLimit;
        public long PerJobUserTimeLimit;
        public uint LimitFlags;
        public UIntPtr MinimumWorkingSetSize;
        public UIntPtr MaximumWorkingSetSize;
        public uint ActiveProcessLimit;
        public UIntPtr Affinity;
        public uint PriorityClass;
        public uint SchedulingClass;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct IO_COUNTERS
    {
        public ulong ReadOperationCount;
        public ulong WriteOperationCount;
        public ulong OtherOperationCount;
        public ulong ReadTransferCount;
        public ulong WriteTransferCount;
        public ulong OtherTransferCount;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct JOBOBJECT_EXTENDED_LIMIT_INFORMATION
    {
        public JOBOBJECT_BASIC_LIMIT_INFORMATION BasicLimitInformation;
        public IO_COUNTERS IoInfo;
        public UIntPtr ProcessMemoryLimit;
        public UIntPtr JobMemoryLimit;
        public UIntPtr PeakProcessMemoryUsed;
        public UIntPtr PeakJobMemoryUsed;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct JOBOBJECT_BASIC_UI_RESTRICTIONS
    {
        public uint UIRestrictionsClass;
    }

    [DllImport("kernel32.dll")]
    private static extern IntPtr GetCurrentProcess();

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern IntPtr GetStdHandle(int nStdHandle);

    [DllImport("kernel32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool DuplicateHandle(
        IntPtr hSourceProcessHandle,
        IntPtr hSourceHandle,
        IntPtr hTargetProcessHandle,
        out IntPtr lpTargetHandle,
        uint dwDesiredAccess,
        [MarshalAs(UnmanagedType.Bool)] bool bInheritHandle,
        uint dwOptions);

    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    private static extern IntPtr CreateFileW(
        string lpFileName,
        uint dwDesiredAccess,
        uint dwShareMode,
        ref SECURITY_ATTRIBUTES lpSecurityAttributes,
        uint dwCreationDisposition,
        uint dwFlagsAndAttributes,
        IntPtr hTemplateFile);

    [DllImport("kernel32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool CloseHandle(IntPtr hObject);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern IntPtr LocalFree(IntPtr hMem);

    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    private static extern IntPtr CreateJobObjectW(IntPtr lpJobAttributes, string lpName);

    [DllImport("kernel32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool QueryInformationJobObject(
        IntPtr hJob,
        int JobObjectInfoClass,
        IntPtr lpJobObjectInfo,
        uint cbJobObjectInfoLength,
        out uint lpReturnLength);

    [DllImport("kernel32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool SetInformationJobObject(
        IntPtr hJob,
        int JobObjectInfoClass,
        IntPtr lpJobObjectInfo,
        uint cbJobObjectInfoLength);

    [DllImport("kernel32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool AssignProcessToJobObject(IntPtr hJob, IntPtr hProcess);

    [DllImport("kernel32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool TerminateJobObject(IntPtr hJob, uint uExitCode);

    [DllImport("kernel32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool TerminateProcess(IntPtr hProcess, uint uExitCode);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern uint ResumeThread(IntPtr hThread);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern uint WaitForSingleObject(IntPtr hHandle, uint dwMilliseconds);

    [DllImport("kernel32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool GetExitCodeProcess(IntPtr hProcess, out uint lpExitCode);

    [DllImport("kernel32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool InitializeProcThreadAttributeList(
        IntPtr lpAttributeList,
        int dwAttributeCount,
        int dwFlags,
        ref IntPtr lpSize);

    [DllImport("kernel32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool UpdateProcThreadAttribute(
        IntPtr lpAttributeList,
        uint dwFlags,
        IntPtr Attribute,
        IntPtr lpValue,
        IntPtr cbSize,
        IntPtr lpPreviousValue,
        IntPtr lpReturnSize);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern void DeleteProcThreadAttributeList(IntPtr lpAttributeList);

    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool CreateProcessW(
        string lpApplicationName,
        StringBuilder lpCommandLine,
        IntPtr lpProcessAttributes,
        IntPtr lpThreadAttributes,
        [MarshalAs(UnmanagedType.Bool)] bool bInheritHandles,
        uint dwCreationFlags,
        IntPtr lpEnvironment,
        string lpCurrentDirectory,
        ref STARTUPINFOEX lpStartupInfo,
        out PROCESS_INFORMATION lpProcessInformation);

    [DllImport("userenv.dll", CharSet = CharSet.Unicode)]
    private static extern int CreateAppContainerProfile(
        string pszAppContainerName,
        string pszDisplayName,
        string pszDescription,
        IntPtr pCapabilities,
        uint dwCapabilityCount,
        out IntPtr ppSidAppContainerSid);

    [DllImport("userenv.dll", CharSet = CharSet.Unicode)]
    private static extern int DeriveAppContainerSidFromAppContainerName(
        string pszAppContainerName,
        out IntPtr ppsidAppContainerSid);

    [DllImport("userenv.dll", CharSet = CharSet.Unicode)]
    private static extern int DeleteAppContainerProfile(string pszAppContainerName);

    [DllImport("advapi32.dll")]
    private static extern IntPtr FreeSid(IntPtr pSid);

    [DllImport("advapi32.dll")]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool EqualSid(IntPtr pSid1, IntPtr pSid2);

    [DllImport("advapi32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool GetAclInformation(
        IntPtr pAcl,
        out ACL_SIZE_INFORMATION pAclInformation,
        uint nAclInformationLength,
        int dwAclInformationClass);

    [DllImport("advapi32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool GetAce(IntPtr pAcl, uint dwAceIndex, out IntPtr pAce);

    [DllImport("advapi32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool InitializeAcl(IntPtr pAcl, uint nAclLength, uint dwAclRevision);

    [DllImport("advapi32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool GetSecurityDescriptorControl(IntPtr pSecurityDescriptor, out ushort pControl, out uint lpdwRevision);

    [DllImport("advapi32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool AddAce(IntPtr pAcl, uint dwAceRevision, uint dwStartingAceIndex, IntPtr pAceList, uint nAceListLength);

    [DllImport("advapi32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool InitializeSecurityDescriptor(IntPtr pSecurityDescriptor, uint dwRevision);

    [DllImport("advapi32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool SetSecurityDescriptorDacl(
        IntPtr pSecurityDescriptor,
        [MarshalAs(UnmanagedType.Bool)] bool bDaclPresent,
        IntPtr pDacl,
        [MarshalAs(UnmanagedType.Bool)] bool bDaclDefaulted);

    [DllImport("advapi32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool SetFileSecurityW(string lpFileName, uint SecurityInformation, IntPtr pSecurityDescriptor);

    [DllImport("advapi32.dll", CharSet = CharSet.Unicode)]
    private static extern uint GetNamedSecurityInfoW(
        string pObjectName,
        uint ObjectType,
        uint SecurityInfo,
        IntPtr ppsidOwner,
        IntPtr ppsidGroup,
        out IntPtr ppDacl,
        IntPtr ppSacl,
        out IntPtr ppSecurityDescriptor);

    [DllImport("advapi32.dll", CharSet = CharSet.Unicode)]
    private static extern uint SetEntriesInAclW(
        uint cCountOfExplicitEntries,
        ref EXPLICIT_ACCESS pListOfExplicitEntries,
        IntPtr OldAcl,
        out IntPtr NewAcl);

    [DllImport("advapi32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool OpenProcessToken(
        IntPtr ProcessHandle,
        uint DesiredAccess,
        out IntPtr TokenHandle);

    [DllImport("advapi32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool CreateRestrictedToken(
        IntPtr ExistingTokenHandle,
        uint Flags,
        uint DisableSidCount,
        IntPtr SidsToDisable,
        uint DeletePrivilegeCount,
        IntPtr PrivilegesToDelete,
        uint RestrictedSidCount,
        IntPtr SidsToRestrict,
        out IntPtr NewTokenHandle);

    [DllImport("advapi32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool ConvertStringSidToSidW(string StringSid, out IntPtr Sid);

    [DllImport("advapi32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool ConvertSidToStringSidW(IntPtr Sid, out IntPtr StringSid);

    [DllImport("advapi32.dll")]
    private static extern uint GetLengthSid(IntPtr pSid);

    [DllImport("advapi32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool SetTokenInformation(
        IntPtr TokenHandle,
        int TokenInformationClass,
        IntPtr TokenInformation,
        uint TokenInformationLength);

    [DllImport("advapi32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool GetTokenInformation(
        IntPtr TokenHandle,
        int TokenInformationClass,
        IntPtr TokenInformation,
        uint TokenInformationLength,
        out uint ReturnLength);

    [DllImport("advapi32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool CreateProcessAsUserW(
        IntPtr hToken,
        string lpApplicationName,
        StringBuilder lpCommandLine,
        IntPtr lpProcessAttributes,
        IntPtr lpThreadAttributes,
        [MarshalAs(UnmanagedType.Bool)] bool bInheritHandles,
        uint dwCreationFlags,
        IntPtr lpEnvironment,
        string lpCurrentDirectory,
        ref STARTUPINFOEX lpStartupInfo,
        out PROCESS_INFORMATION lpProcessInformation);

    [DllImport("advapi32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool ConvertStringSecurityDescriptorToSecurityDescriptorW(
        string StringSecurityDescriptor,
        uint StringSDRevision,
        out IntPtr SecurityDescriptor,
        out uint SecurityDescriptorSize);

    [DllImport("advapi32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool GetSecurityDescriptorDacl(
        IntPtr pSecurityDescriptor,
        [MarshalAs(UnmanagedType.Bool)] out bool lpbDaclPresent,
        out IntPtr pDacl,
        [MarshalAs(UnmanagedType.Bool)] out bool lpbDaclDefaulted);

    [DllImport("advapi32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool GetSecurityDescriptorSacl(
        IntPtr pSecurityDescriptor,
        [MarshalAs(UnmanagedType.Bool)] out bool lpbSaclPresent,
        out IntPtr pSacl,
        [MarshalAs(UnmanagedType.Bool)] out bool lpbSaclDefaulted);

    [StructLayout(LayoutKind.Sequential)]
    private struct COORD
    {
        public short X;
        public short Y;
    }

    [DllImport("kernel32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool CreatePipe(
        out IntPtr hReadPipe,
        out IntPtr hWritePipe,
        IntPtr lpPipeAttributes,
        uint nSize);

    [DllImport("kernel32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool SetHandleInformation(
        IntPtr hObject,
        uint dwMask,
        uint dwFlags);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern int CreatePseudoConsole(
        COORD size,
        IntPtr hInput,
        IntPtr hOutput,
        uint dwFlags,
        out IntPtr phPC);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern int ResizePseudoConsole(
        IntPtr hPC,
        COORD size);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern void ClosePseudoConsole(IntPtr hPC);

    [DllImport("advapi32.dll", CharSet = CharSet.Unicode)]
    private static extern uint SetNamedSecurityInfoW(
        string pObjectName,
        uint ObjectType,
        uint SecurityInfo,
        IntPtr psidOwner,
        IntPtr psidGroup,
        IntPtr pDacl,
        IntPtr pSacl);

    #endregion
}

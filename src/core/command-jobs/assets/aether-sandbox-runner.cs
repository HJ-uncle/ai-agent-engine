using System;
using System.Collections;
using System.Collections.Generic;
using System.ComponentModel;
using System.Diagnostics;
using System.IO;
using System.IO.Pipes;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;

internal static class Program
{
    private const int PROTOCOL_VERSION = 1;
    private const int DEFAULT_MAX_PROCESSES = 64;
    private const int MAX_ALLOWED_PROCESSES = 1024;

    // Infrastructure exit codes (70-74), distinct from normal child exit codes.
    private const int EXIT_INVALID_ARGS = 70;
    private const int EXIT_TOKEN_ERROR = 71;
    private const int EXIT_JOB_ERROR = 72;
    private const int EXIT_LAUNCH_ERROR = 73;
    private const int EXIT_WAIT_ERROR = 74;

    private const string LOW_INTEGRITY_SID = "S-1-16-4096";
    private const string LOW_INTEGRITY_DIR_SDDL = "S:(ML;OICI;NW;;;LW)";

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
    private const uint SE_GROUP_INTEGRITY = 0x00000020;

    private const int JobObjectBasicUIRestrictions = 4;
    private const int JobObjectExtendedLimitInformation = 9;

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
    private const uint LABEL_SECURITY_INFORMATION = 0x00000010;

    private static readonly IntPtr INVALID_HANDLE_VALUE = new IntPtr(-1);
    private static readonly IntPtr PROC_THREAD_ATTRIBUTE_HANDLE_LIST = new IntPtr(0x00020002);

    private sealed class RunnerOptions
    {
        public int ProtocolVersion = PROTOCOL_VERSION;
        public string Mode = "read-only";
        public string Cwd;
        public string StdinMode = "null";
        public string ControlChannel;
        public string SandboxTempDir;
        public int MaxProcesses = DEFAULT_MAX_PROCESSES;
        public int MaxMemoryMb = 0;
        public bool SelfTest = false;
        public bool VerbatimArgs = false;
        public string Cmd;
        public readonly List<string> Args = new List<string>();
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

        public void StartTerminateListener(IntPtr jobHandle, ManualResetEvent stopSignal)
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

        public void Dispose()
        {
            try { _writer.Dispose(); } catch { }
            try { _reader.Dispose(); } catch { }
            try { _pipe.Dispose(); } catch { }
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

        return RunSandboxedCommand(options);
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
                    if (!int.TryParse(value, out version) || version != PROTOCOL_VERSION)
                    {
                        error = "unsupported protocol version: " + value;
                        return false;
                    }
                    options.ProtocolVersion = version;
                    break;
                case "--mode":
                    if (value != "read-only" && value != "restricted")
                    {
                        error = "unsupported mode: " + value;
                        return false;
                    }
                    options.Mode = value;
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

            string json = "{"
                + "\"ok\":true,"
                + "\"protocolVersion\":" + PROTOCOL_VERSION + ","
                + "\"runner\":\"aether-sandbox-runner\","
                + "\"integritySid\":\"" + EscapeJson(actualIntegritySid) + "\","
                + "\"integrityLevel\":\"low\","
                + "\"restrictedToken\":true,"
                + "\"jobObject\":true,"
                + "\"uiLimitAll\":true,"
                + "\"defaultMaxProcesses\":" + options.MaxProcesses
                + "}";
            Console.Out.WriteLine(json);
            Console.Out.Flush();
            return 0;
        }
        finally
        {
            SafeCloseHandle(ref jobHandle);
            SafeCloseHandle(ref restrictedToken);
        }
    }

    private static int RunSandboxedCommand(RunnerOptions options)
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
                ReportSpawnError(control, tokenErr, "restricted token setup failed: " + tokenMsg);
                Console.Error.WriteLine("[aether-sandbox-runner] token error (" + tokenErr + "): " + tokenMsg);
                return EXIT_TOKEN_ERROR;
            }

            int jobErr;
            string jobMsg;
            if (!TryCreateHardenedJobObject(options.MaxProcesses, options.MaxMemoryMb, out jobHandle, out jobErr, out jobMsg))
            {
                ReportSpawnError(control, jobErr, "job object setup failed: " + jobMsg);
                Console.Error.WriteLine("[aether-sandbox-runner] job error (" + jobErr + "): " + jobMsg);
                return EXIT_JOB_ERROR;
            }

            if (!string.IsNullOrEmpty(options.SandboxTempDir))
            {
                int tempErr;
                string tempMsg;
                if (!TryPrepareSandboxTempDir(options.SandboxTempDir, out ownedTempDir, out tempErr, out tempMsg))
                {
                    ReportSpawnError(control, tempErr, "sandbox temp dir setup failed: " + tempMsg);
                    Console.Error.WriteLine("[aether-sandbox-runner] temp dir error (" + tempErr + "): " + tempMsg);
                    return EXIT_LAUNCH_ERROR;
                }
                envBlock = BuildUnicodeEnvironmentBlockWithTemp(ownedTempDir);
            }

            int handleErr;
            string handleMsg;
            if (!TryPrepareInheritableStdHandles(options.StdinMode == "pipe", out hStdIn, out hStdOut, out hStdErr, out handleErr, out handleMsg))
            {
                ReportSpawnError(control, handleErr, "std handle setup failed: " + handleMsg);
                Console.Error.WriteLine("[aether-sandbox-runner] handle error (" + handleErr + "): " + handleMsg);
                return EXIT_LAUNCH_ERROR;
            }

            string applicationName = ResolveApplicationName(options.Cmd);
            string commandLine = BuildCommandLine(options.Cmd, options.Args, options.VerbatimArgs);
            string cwd = string.IsNullOrEmpty(options.Cwd) ? Environment.CurrentDirectory : options.Cwd;

            uint childPid;
            int launchErr;
            string launchMsg;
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
                out hProcess,
                out hThread,
                out childPid,
                out assignedToJob,
                out launchErr,
                out launchMsg))
            {
                ReportSpawnError(control, launchErr, launchMsg);
                Console.Error.WriteLine("[aether-sandbox-runner] launch error (" + launchErr + "): " + launchMsg);
                return assignedToJob ? EXIT_LAUNCH_ERROR : EXIT_JOB_ERROR;
            }

            // Close runner's copies of inheritable std handles now that the child owns them.
            SafeCloseHandle(ref hStdIn);
            SafeCloseHandle(ref hStdOut);
            SafeCloseHandle(ref hStdErr);

            if (control != null)
            {
                string startedJson = "{"
                    + "\"type\":\"started\","
                    + "\"protocolVersion\":" + PROTOCOL_VERSION + ","
                    + "\"supervisorPid\":" + Process.GetCurrentProcess().Id + ","
                    + "\"pid\":" + childPid + ","
                    + "\"mode\":\"" + EscapeJson(options.Mode) + "\","
                    + "\"integritySid\":\"" + EscapeJson(actualIntegritySid) + "\""
                    + "}";
                control.WriteLine(startedJson);
                control.StartTerminateListener(jobHandle, stopSignal);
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

            return unchecked((int)childExitCode);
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
            // Closing the Job Object triggers KILL_ON_JOB_CLOSE for any remaining descendants.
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
        // When launched from an elevated Administrator process, TokenOwner defaults to
        // BUILTIN\Administrators and TokenDefaultDacl only grants Administrators+SYSTEM.
        // Because LUA_TOKEN marks Administrators deny-only, the child would fail DLL init
        // (0xC0000142) unless TokenOwner and TokenDefaultDacl include TokenUser.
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

            // Set TokenOwner = TokenUser (copy SID right after TOKEN_OWNER struct).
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

            // Best-effort TokenOwner update (succeeds on both standard & elevated tokens when userSid matches).
            SetTokenInformation(restrictedToken, TokenOwner, ownerBuf, (uint)ownerTotalSize);

            // Build clean DefaultDacl granting GENERIC_ALL to TokenUser and SYSTEM.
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
            // Never alter ACL/MIC labels on a pre-existing directory; always create a runner-owned empty directory.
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

    private static IntPtr BuildUnicodeEnvironmentBlockWithTemp(string tempDir)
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
        entries["TEMP"] = tempDir;
        entries["TMP"] = tempDir;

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
            // Fallback to NUL if parent std handle cannot be duplicated.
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

        uint baseFlags = CREATE_SUSPENDED | CREATE_NO_WINDOW | EXTENDED_STARTUPINFO_PRESENT;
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

            STARTUPINFOEX siEx = new STARTUPINFOEX();
            siEx.StartupInfo.cb = Marshal.SizeOf(typeof(STARTUPINFOEX));
            siEx.StartupInfo.dwFlags = STARTF_USESTDHANDLES;
            siEx.StartupInfo.hStdInput = hStdIn;
            siEx.StartupInfo.hStdOutput = hStdOut;
            siEx.StartupInfo.hStdError = hStdErr;
            siEx.lpAttributeList = attrList;

            var cmdBuilder = new StringBuilder(commandLine);
            if (!CreateProcessAsUserW(
                restrictedToken,
                applicationName,
                cmdBuilder,
                IntPtr.Zero,
                IntPtr.Zero,
                true,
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
            // Let CreateProcessAsUserW resolve via PATH / report Win32 error.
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

    private static void ReportSpawnError(ControlPipeSession control, int win32Error, string message)
    {
        if (control == null) return;
        string json = "{"
            + "\"type\":\"spawn_error\","
            + "\"protocolVersion\":" + PROTOCOL_VERSION + ","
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

    #region Win32 Structs & P/Invoke

    [StructLayout(LayoutKind.Sequential)]
    private struct SID_AND_ATTRIBUTES
    {
        public IntPtr Sid;
        public uint Attributes;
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

using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.Diagnostics;
using System.IO;
using System.IO.Pipes;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;

// Generic Windows Job Object command supervisor.
// - Containment: anonymous Job Object with JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE only
//   (no BREAKAWAY_OK / SILENT_BREAKAWAY_OK), so detached descendants remain contained.
// - Data plane: stdin/stdout/stderr are inherited verbatim by the target process.
// - Control plane: dedicated Named Pipe + launch spec via temporary env var that is
//   scrubbed before CreateProcessW so it never leaks to the target process.
public static class AetherCommandSupervisor {
  const string DefaultSpecEnvName = "AETHER_CMD_SUPERVISOR_SPEC";

  const uint SYNCHRONIZE = 0x00100000;
  const uint CREATE_SUSPENDED = 0x00000004;
  const uint CREATE_NO_WINDOW = 0x08000000;
  const int STARTF_USESTDHANDLES = 0x00000100;

  const int STD_INPUT_HANDLE = -10;
  const int STD_OUTPUT_HANDLE = -11;
  const int STD_ERROR_HANDLE = -12;

  const int JobObjectBasicAccountingInformation = 1;
  const int JobObjectExtendedLimitInformation = 9;
  const uint JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE = 0x00002000;

  const uint WAIT_OBJECT_0 = 0x00000000;
  const uint WAIT_TIMEOUT = 0x00000102;
  const uint WAIT_FAILED = 0xFFFFFFFF;
  const uint INFINITE = 0xFFFFFFFF;

  static readonly IntPtr INVALID_HANDLE_VALUE = new IntPtr(-1);
  static readonly object PipeWriteGate = new object();

  static int _shuttingDown;
  static int _cancelTriggered;

  sealed class LaunchSpec {
    public string ApplicationName;
    public string CommandLine;
    public string Cwd;
    public int ParentPid;
    public string PipeName;
    public List<string> StripEnvKeys;
  }

  public static int Main(string[] args) {
    string specEnvName = DefaultSpecEnvName;
    for (int i = 0; i < args.Length; i++) {
      if (args[i] == "--spec-env" && i + 1 < args.Length) {
        specEnvName = args[++i];
      }
    }

    string encodedSpec = Environment.GetEnvironmentVariable(specEnvName);
    Environment.SetEnvironmentVariable(specEnvName, null);
    if (string.IsNullOrEmpty(encodedSpec)) {
      return 101;
    }

    LaunchSpec spec;
    try {
      byte[] rawBytes = Convert.FromBase64String(encodedSpec);
      string jsonText = Encoding.UTF8.GetString(rawBytes);
      spec = ParseSpec(jsonText);
    } catch {
      return 102;
    }

    if (spec.StripEnvKeys != null) {
      for (int i = 0; i < spec.StripEnvKeys.Count; i++) {
        string key = spec.StripEnvKeys[i];
        if (!string.IsNullOrEmpty(key)) {
          Environment.SetEnvironmentVariable(key, null);
        }
      }
    }

    if (string.IsNullOrEmpty(spec.CommandLine) || string.IsNullOrEmpty(spec.PipeName) || spec.ParentPid <= 0) {
      return 103;
    }

    NamedPipeClientStream pipe = null;
    StreamWriter pipeWriter = null;
    IntPtr hParent = IntPtr.Zero;
    IntPtr hJob = IntPtr.Zero;
    IntPtr hCancelEvent = IntPtr.Zero;
    PROCESS_INFORMATION pi = new PROCESS_INFORMATION();

    try {
      pipe = new NamedPipeClientStream(".", spec.PipeName, PipeDirection.InOut, PipeOptions.Asynchronous);
      pipe.Connect(10000);
      pipeWriter = new StreamWriter(pipe, new UTF8Encoding(false));
      pipeWriter.AutoFlush = true;

      hParent = OpenProcess(SYNCHRONIZE, false, spec.ParentPid);
      if (hParent == IntPtr.Zero) {
        int openErr = Marshal.GetLastWin32Error();
        SendSpawnError(pipeWriter, openErr, "Parent process unavailable: " + new Win32Exception(openErr).Message);
        return 104;
      }

      hJob = CreateJobObjectW(IntPtr.Zero, null);
      if (hJob == IntPtr.Zero) {
        int jobErr = Marshal.GetLastWin32Error();
        SendSpawnError(pipeWriter, jobErr, "CreateJobObjectW failed: " + new Win32Exception(jobErr).Message);
        return 105;
      }

      JOBOBJECT_EXTENDED_LIMIT_INFORMATION limits = new JOBOBJECT_EXTENDED_LIMIT_INFORMATION();
      limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
      if (!SetInformationJobObject(hJob, JobObjectExtendedLimitInformation, ref limits, Marshal.SizeOf(typeof(JOBOBJECT_EXTENDED_LIMIT_INFORMATION)))) {
        int limitErr = Marshal.GetLastWin32Error();
        SendSpawnError(pipeWriter, limitErr, "SetInformationJobObject failed: " + new Win32Exception(limitErr).Message);
        return 106;
      }

      hCancelEvent = CreateEventW(IntPtr.Zero, true, false, null);
      if (hCancelEvent == IntPtr.Zero) {
        int evErr = Marshal.GetLastWin32Error();
        SendSpawnError(pipeWriter, evErr, "CreateEventW failed: " + new Win32Exception(evErr).Message);
        return 107;
      }

      StartControlReader(pipe, hCancelEvent);

      if (WaitForSingleObject(hParent, 0) == WAIT_OBJECT_0 || Volatile.Read(ref _cancelTriggered) != 0) {
        return 1;
      }

      IntPtr hStdIn = GetStdHandle(STD_INPUT_HANDLE);
      IntPtr hStdOut = GetStdHandle(STD_OUTPUT_HANDLE);
      IntPtr hStdErr = GetStdHandle(STD_ERROR_HANDLE);

      STARTUPINFO si = new STARTUPINFO();
      si.cb = Marshal.SizeOf(typeof(STARTUPINFO));
      si.dwFlags = STARTF_USESTDHANDLES;
      si.hStdInput = hStdIn;
      si.hStdOutput = hStdOut;
      si.hStdError = hStdErr;

      string appName = string.IsNullOrEmpty(spec.ApplicationName) ? null : spec.ApplicationName;
      string cwd = string.IsNullOrEmpty(spec.Cwd) ? null : spec.Cwd;
      StringBuilder cmdLine = new StringBuilder(spec.CommandLine);

      bool created = CreateProcessW(
        appName,
        cmdLine,
        IntPtr.Zero,
        IntPtr.Zero,
        true,
        CREATE_SUSPENDED | CREATE_NO_WINDOW,
        IntPtr.Zero,
        cwd,
        ref si,
        out pi
      );

      if (!created) {
        int createErr = Marshal.GetLastWin32Error();
        SendSpawnError(pipeWriter, createErr, new Win32Exception(createErr).Message);
        return 127;
      }

      if (!AssignProcessToJobObject(hJob, pi.hProcess)) {
        int assignErr = Marshal.GetLastWin32Error();
        TerminateProcess(pi.hProcess, 126);
        WaitForSingleObject(pi.hProcess, 5000);
        SendSpawnError(pipeWriter, assignErr, "AssignProcessToJobObject failed: " + new Win32Exception(assignErr).Message);
        return 126;
      }

      if (ResumeThread(pi.hThread) == 0xFFFFFFFF) {
        int resumeErr = Marshal.GetLastWin32Error();
        TerminateAndDrainJob(hJob);
        SendSpawnError(pipeWriter, resumeErr, "ResumeThread failed: " + new Win32Exception(resumeErr).Message);
        return 125;
      }

      CloseHandle(pi.hThread);
      pi.hThread = IntPtr.Zero;

      // Release supervisor's copies of inherited stdio handles so pipe EOF/EPIPE
      // reflects only the target process tree.
      CloseStdHandles(hStdIn, hStdOut, hStdErr);

      SendJsonLine(pipeWriter, "{\"event\":\"started\",\"pid\":" + pi.dwProcessId + "}");

      IntPtr[] primaryWait = new IntPtr[] { pi.hProcess, hParent, hCancelEvent };
      uint waitResult = WaitForMultipleObjects(3, primaryWait, false, INFINITE);

      if (waitResult == WAIT_OBJECT_0 + 1 || waitResult == WAIT_OBJECT_0 + 2 || waitResult == WAIT_FAILED) {
        Interlocked.Exchange(ref _shuttingDown, 1);
        TerminateAndDrainJob(hJob);
        CloseHandle(hJob);
        hJob = IntPtr.Zero;
        SendJsonLine(pipeWriter, "{\"event\":\"exited\",\"exitCode\":1,\"terminated\":true}");
        return 1;
      }

      uint rawExitCode;
      if (!GetExitCodeProcess(pi.hProcess, out rawExitCode)) {
        rawExitCode = 1;
      }
      CloseHandle(pi.hProcess);
      pi.hProcess = IntPtr.Zero;

      // If descendants are still active in the Job (e.g. a launcher that exited
      // while its child holds stdio or runs background work), keep supervising the
      // Job until all members exit, cancel arrives, or the parent engine exits.
      IntPtr[] postLeaderWait = new IntPtr[] { hParent, hCancelEvent };
      while (GetActiveProcesses(hJob) > 0) {
        uint secondary = WaitForMultipleObjects(2, postLeaderWait, false, 20);
        if (secondary == WAIT_OBJECT_0 || secondary == WAIT_OBJECT_0 + 1 || secondary == WAIT_FAILED) {
          Interlocked.Exchange(ref _shuttingDown, 1);
          TerminateAndDrainJob(hJob);
          CloseHandle(hJob);
          hJob = IntPtr.Zero;
          SendJsonLine(pipeWriter, "{\"event\":\"exited\",\"exitCode\":1,\"terminated\":true}");
          return 1;
        }
      }

      Interlocked.Exchange(ref _shuttingDown, 1);
      CloseHandle(hJob);
      hJob = IntPtr.Zero;

      int exitCode = unchecked((int)rawExitCode);
      SendJsonLine(pipeWriter, "{\"event\":\"exited\",\"exitCode\":" + exitCode + ",\"terminated\":false}");
      return exitCode;
    } catch {
      Interlocked.Exchange(ref _shuttingDown, 1);
      if (hJob != IntPtr.Zero) {
        TerminateAndDrainJob(hJob);
      }
      return 120;
    } finally {
      Interlocked.Exchange(ref _shuttingDown, 1);
      if (pi.hThread != IntPtr.Zero) CloseHandle(pi.hThread);
      if (pi.hProcess != IntPtr.Zero) CloseHandle(pi.hProcess);
      if (hJob != IntPtr.Zero) CloseHandle(hJob);
      if (hCancelEvent != IntPtr.Zero) CloseHandle(hCancelEvent);
      if (hParent != IntPtr.Zero) CloseHandle(hParent);
      if (pipeWriter != null) {
        try { pipeWriter.Dispose(); } catch { }
      } else if (pipe != null) {
        try { pipe.Dispose(); } catch { }
      }
    }
  }

  static void StartControlReader(NamedPipeClientStream pipe, IntPtr hCancelEvent) {
    Thread thread = new Thread(delegate() {
      try {
        using (StreamReader reader = new StreamReader(pipe, new UTF8Encoding(false), false, 1024, true)) {
          while (true) {
            string line = reader.ReadLine();
            if (line == null) {
              if (Volatile.Read(ref _shuttingDown) == 0) {
                Interlocked.Exchange(ref _cancelTriggered, 1);
                SetEvent(hCancelEvent);
              }
              return;
            }
            string trimmed = line.Trim();
            if (trimmed == "terminate" || trimmed.IndexOf("\"terminate\"", StringComparison.Ordinal) >= 0) {
              Interlocked.Exchange(ref _cancelTriggered, 1);
              SetEvent(hCancelEvent);
              return;
            }
          }
        }
      } catch {
        if (Volatile.Read(ref _shuttingDown) == 0) {
          Interlocked.Exchange(ref _cancelTriggered, 1);
          SetEvent(hCancelEvent);
        }
      }
    });
    thread.IsBackground = true;
    thread.Start();
  }

  static void CloseStdHandles(IntPtr hIn, IntPtr hOut, IntPtr hErr) {
    SetStdHandle(STD_INPUT_HANDLE, IntPtr.Zero);
    SetStdHandle(STD_OUTPUT_HANDLE, IntPtr.Zero);
    SetStdHandle(STD_ERROR_HANDLE, IntPtr.Zero);

    if (IsClosableHandle(hIn)) {
      CloseHandle(hIn);
    }
    if (IsClosableHandle(hOut) && hOut != hIn) {
      CloseHandle(hOut);
    }
    if (IsClosableHandle(hErr) && hErr != hIn && hErr != hOut) {
      CloseHandle(hErr);
    }
  }

  static bool IsClosableHandle(IntPtr handle) {
    return handle != IntPtr.Zero && handle != INVALID_HANDLE_VALUE;
  }

  static uint GetActiveProcesses(IntPtr hJob) {
    JOBOBJECT_BASIC_ACCOUNTING_INFORMATION info = new JOBOBJECT_BASIC_ACCOUNTING_INFORMATION();
    int returned;
    if (!QueryInformationJobObject(hJob, JobObjectBasicAccountingInformation, ref info, Marshal.SizeOf(typeof(JOBOBJECT_BASIC_ACCOUNTING_INFORMATION)), out returned)) {
      return 0;
    }
    return info.ActiveProcesses;
  }

  static void TerminateAndDrainJob(IntPtr hJob) {
    TerminateJobObject(hJob, 1);
    Stopwatch watch = Stopwatch.StartNew();
    while (GetActiveProcesses(hJob) > 0 && watch.ElapsedMilliseconds < 5000) {
      Thread.Sleep(5);
      if (GetActiveProcesses(hJob) > 0) {
        TerminateJobObject(hJob, 1);
      }
    }
  }

  static void SendSpawnError(StreamWriter writer, int win32Error, string message) {
    SendJsonLine(
      writer,
      "{\"event\":\"spawn_error\",\"win32Error\":" + win32Error + ",\"message\":\"" + EscapeJson(message ?? string.Empty) + "\"}"
    );
  }

  static void SendJsonLine(StreamWriter writer, string jsonLine) {
    if (writer == null) return;
    lock (PipeWriteGate) {
      try {
        writer.Write(jsonLine);
        writer.Write('\n');
        writer.Flush();
      } catch {
        // Control pipe may already be closed during teardown.
      }
    }
  }

  static string EscapeJson(string value) {
    StringBuilder sb = new StringBuilder(value.Length + 16);
    for (int i = 0; i < value.Length; i++) {
      char c = value[i];
      switch (c) {
        case '"': sb.Append("\\\""); break;
        case '\\': sb.Append("\\\\"); break;
        case '\b': sb.Append("\\b"); break;
        case '\f': sb.Append("\\f"); break;
        case '\n': sb.Append("\\n"); break;
        case '\r': sb.Append("\\r"); break;
        case '\t': sb.Append("\\t"); break;
        default:
          if (c < 0x20) {
            sb.Append("\\u");
            sb.Append(((int)c).ToString("x4"));
          } else {
            sb.Append(c);
          }
          break;
      }
    }
    return sb.ToString();
  }

  static LaunchSpec ParseSpec(string json) {
    Dictionary<string, object> obj = (Dictionary<string, object>)new MiniJsonParser(json).ParseValue();
    LaunchSpec spec = new LaunchSpec();
    object val;
    if (obj.TryGetValue("applicationName", out val) && val is string) spec.ApplicationName = (string)val;
    if (obj.TryGetValue("commandLine", out val) && val is string) spec.CommandLine = (string)val;
    if (obj.TryGetValue("cwd", out val) && val is string) spec.Cwd = (string)val;
    if (obj.TryGetValue("parentPid", out val) && val != null) spec.ParentPid = Convert.ToInt32(val);
    if (obj.TryGetValue("pipeName", out val) && val is string) spec.PipeName = (string)val;
    if (obj.TryGetValue("stripEnvKeys", out val) && val is List<object>) {
      List<object> rawList = (List<object>)val;
      spec.StripEnvKeys = new List<string>(rawList.Count);
      for (int i = 0; i < rawList.Count; i++) {
        if (rawList[i] is string) spec.StripEnvKeys.Add((string)rawList[i]);
      }
    }
    return spec;
  }

  sealed class MiniJsonParser {
    readonly string _src;
    int _pos;

    public MiniJsonParser(string src) {
      _src = src;
      _pos = 0;
    }

    public object ParseValue() {
      SkipWhitespace();
      if (_pos >= _src.Length) throw new FormatException("Unexpected end of JSON");
      char c = _src[_pos];
      if (c == '{') return ParseObject();
      if (c == '[') return ParseArray();
      if (c == '"') return ParseString();
      if (c == 't') { ExpectLiteral("true"); return true; }
      if (c == 'f') { ExpectLiteral("false"); return false; }
      if (c == 'n') { ExpectLiteral("null"); return null; }
      if (c == '-' || (c >= '0' && c <= '9')) return ParseNumber();
      throw new FormatException("Unexpected JSON character");
    }

    Dictionary<string, object> ParseObject() {
      _pos++; // '{'
      Dictionary<string, object> map = new Dictionary<string, object>(StringComparer.Ordinal);
      SkipWhitespace();
      if (_pos < _src.Length && _src[_pos] == '}') { _pos++; return map; }
      while (true) {
        SkipWhitespace();
        string key = ParseString();
        SkipWhitespace();
        if (_pos >= _src.Length || _src[_pos] != ':') throw new FormatException("Expected ':'");
        _pos++;
        map[key] = ParseValue();
        SkipWhitespace();
        if (_pos >= _src.Length) throw new FormatException("Unterminated object");
        char next = _src[_pos++];
        if (next == '}') return map;
        if (next != ',') throw new FormatException("Expected ',' or '}'");
      }
    }

    List<object> ParseArray() {
      _pos++; // '['
      List<object> list = new List<object>();
      SkipWhitespace();
      if (_pos < _src.Length && _src[_pos] == ']') { _pos++; return list; }
      while (true) {
        list.Add(ParseValue());
        SkipWhitespace();
        if (_pos >= _src.Length) throw new FormatException("Unterminated array");
        char next = _src[_pos++];
        if (next == ']') return list;
        if (next != ',') throw new FormatException("Expected ',' or ']'");
      }
    }

    string ParseString() {
      if (_pos >= _src.Length || _src[_pos] != '"') throw new FormatException("Expected '\"'");
      _pos++;
      StringBuilder sb = new StringBuilder();
      while (_pos < _src.Length) {
        char c = _src[_pos++];
        if (c == '"') return sb.ToString();
        if (c == '\\') {
          if (_pos >= _src.Length) throw new FormatException("Unterminated escape");
          char esc = _src[_pos++];
          switch (esc) {
            case '"': sb.Append('"'); break;
            case '\\': sb.Append('\\'); break;
            case '/': sb.Append('/'); break;
            case 'b': sb.Append('\b'); break;
            case 'f': sb.Append('\f'); break;
            case 'n': sb.Append('\n'); break;
            case 'r': sb.Append('\r'); break;
            case 't': sb.Append('\t'); break;
            case 'u':
              if (_pos + 4 > _src.Length) throw new FormatException("Invalid unicode escape");
              int code = Convert.ToInt32(_src.Substring(_pos, 4), 16);
              _pos += 4;
              sb.Append((char)code);
              break;
            default:
              throw new FormatException("Invalid escape character");
          }
        } else {
          sb.Append(c);
        }
      }
      throw new FormatException("Unterminated string");
    }

    long ParseNumber() {
      int start = _pos;
      if (_src[_pos] == '-') _pos++;
      while (_pos < _src.Length && _src[_pos] >= '0' && _src[_pos] <= '9') _pos++;
      return long.Parse(_src.Substring(start, _pos - start));
    }

    void ExpectLiteral(string literal) {
      if (_pos + literal.Length > _src.Length || string.CompareOrdinal(_src, _pos, literal, 0, literal.Length) != 0) {
        throw new FormatException("Invalid literal");
      }
      _pos += literal.Length;
    }

    void SkipWhitespace() {
      while (_pos < _src.Length) {
        char c = _src[_pos];
        if (c == ' ' || c == '\t' || c == '\r' || c == '\n') _pos++;
        else break;
      }
    }
  }

  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  struct STARTUPINFO {
    public int cb;
    public string lpReserved;
    public string lpDesktop;
    public string lpTitle;
    public int dwX;
    public int dwY;
    public int dwXSize;
    public int dwYSize;
    public int dwXCountChars;
    public int dwYCountChars;
    public int dwFillAttribute;
    public int dwFlags;
    public short wShowWindow;
    public short cbReserved2;
    public IntPtr lpReserved2;
    public IntPtr hStdInput;
    public IntPtr hStdOutput;
    public IntPtr hStdError;
  }

  [StructLayout(LayoutKind.Sequential)]
  struct PROCESS_INFORMATION {
    public IntPtr hProcess;
    public IntPtr hThread;
    public int dwProcessId;
    public int dwThreadId;
  }

  [StructLayout(LayoutKind.Sequential)]
  struct JOBOBJECT_BASIC_LIMIT_INFORMATION {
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
  struct IO_COUNTERS {
    public ulong ReadOperationCount;
    public ulong WriteOperationCount;
    public ulong OtherOperationCount;
    public ulong ReadTransferCount;
    public ulong WriteTransferCount;
    public ulong OtherTransferCount;
  }

  [StructLayout(LayoutKind.Sequential)]
  struct JOBOBJECT_EXTENDED_LIMIT_INFORMATION {
    public JOBOBJECT_BASIC_LIMIT_INFORMATION BasicLimitInformation;
    public IO_COUNTERS IoInfo;
    public UIntPtr ProcessMemoryLimit;
    public UIntPtr JobMemoryLimit;
    public UIntPtr PeakProcessMemoryUsed;
    public UIntPtr PeakJobMemoryUsed;
  }

  [StructLayout(LayoutKind.Sequential)]
  struct JOBOBJECT_BASIC_ACCOUNTING_INFORMATION {
    public long TotalUserTime;
    public long TotalKernelTime;
    public long ThisPeriodTotalUserTime;
    public long ThisPeriodTotalKernelTime;
    public uint TotalPageFaultCount;
    public uint TotalProcesses;
    public uint ActiveProcesses;
    public uint TotalTerminatedProcesses;
  }

  [DllImport("kernel32.dll", SetLastError = true)]
  static extern IntPtr OpenProcess(uint dwDesiredAccess, bool bInheritHandle, int dwProcessId);

  [DllImport("kernel32.dll", SetLastError = true)]
  static extern IntPtr GetStdHandle(int nStdHandle);

  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool SetStdHandle(int nStdHandle, IntPtr hHandle);

  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool CloseHandle(IntPtr hObject);

  [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
  static extern IntPtr CreateEventW(IntPtr lpEventAttributes, bool bManualReset, bool bInitialState, string lpName);

  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool SetEvent(IntPtr hEvent);

  [DllImport("kernel32.dll", SetLastError = true)]
  static extern uint WaitForSingleObject(IntPtr hHandle, uint dwMilliseconds);

  [DllImport("kernel32.dll", SetLastError = true)]
  static extern uint WaitForMultipleObjects(uint nCount, IntPtr[] lpHandles, bool bWaitAll, uint dwMilliseconds);

  [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
  static extern bool CreateProcessW(
    string lpApplicationName,
    StringBuilder lpCommandLine,
    IntPtr lpProcessAttributes,
    IntPtr lpThreadAttributes,
    bool bInheritHandles,
    uint dwCreationFlags,
    IntPtr lpEnvironment,
    string lpCurrentDirectory,
    ref STARTUPINFO lpStartupInfo,
    out PROCESS_INFORMATION lpProcessInformation
  );

  [DllImport("kernel32.dll", SetLastError = true)]
  static extern uint ResumeThread(IntPtr hThread);

  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool GetExitCodeProcess(IntPtr hProcess, out uint lpExitCode);

  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool TerminateProcess(IntPtr hProcess, uint uExitCode);

  [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
  static extern IntPtr CreateJobObjectW(IntPtr lpJobAttributes, string lpName);

  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool AssignProcessToJobObject(IntPtr hJob, IntPtr hProcess);

  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool SetInformationJobObject(IntPtr hJob, int JobObjectInfoClass, ref JOBOBJECT_EXTENDED_LIMIT_INFORMATION lpJobObjectInfo, int cbJobObjectInfoLength);

  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool QueryInformationJobObject(IntPtr hJob, int JobObjectInfoClass, ref JOBOBJECT_BASIC_ACCOUNTING_INFORMATION lpJobObjectInfo, int cbJobObjectInfoLength, out int lpReturnLength);

  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool TerminateJobObject(IntPtr hJob, uint uExitCode);
}

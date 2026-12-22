using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Drawing.Imaging;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Web.Script.Serialization;
using System.Windows;
using System.Windows.Automation;
using System.Windows.Forms;

namespace Aether.DesktopCua
{
    internal static class Program
    {
        private const int ProtocolVersion = 1;

        // DPI awareness
        private static readonly IntPtr DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2 = new IntPtr(-4);

        // System metrics
        private const int SM_XVIRTUALSCREEN = 76;
        private const int SM_YVIRTUALSCREEN = 77;
        private const int SM_CXVIRTUALSCREEN = 78;
        private const int SM_CYVIRTUALSCREEN = 79;

        // Window constants
        private const int DWMWA_EXTENDED_FRAME_BOUNDS = 9;
        private const int DWMWA_CLOAKED = 14;
        private const int GWL_EXSTYLE = -20;
        private const long WS_EX_TOOLWINDOW = 0x00000080L;
        private const long WS_EX_NOACTIVATE = 0x08000000L;
        private const int SW_RESTORE = 9;
        private const uint GA_ROOT = 2;

        // SendInput constants
        private const int INPUT_MOUSE = 0;
        private const int INPUT_KEYBOARD = 1;

        private const uint MOUSEEVENTF_MOVE = 0x0001;
        private const uint MOUSEEVENTF_LEFTDOWN = 0x0002;
        private const uint MOUSEEVENTF_LEFTUP = 0x0004;
        private const uint MOUSEEVENTF_RIGHTDOWN = 0x0008;
        private const uint MOUSEEVENTF_RIGHTUP = 0x0010;
        private const uint MOUSEEVENTF_MIDDLEDOWN = 0x0020;
        private const uint MOUSEEVENTF_MIDDLEUP = 0x0040;
        private const uint MOUSEEVENTF_WHEEL = 0x0800;
        private const uint MOUSEEVENTF_HWHEEL = 0x01000;
        private const uint MOUSEEVENTF_VIRTUALDESK = 0x4000;
        private const uint MOUSEEVENTF_ABSOLUTE = 0x8000;

        private const uint KEYEVENTF_EXTENDEDKEY = 0x0001;
        private const uint KEYEVENTF_KEYUP = 0x0002;
        private const uint KEYEVENTF_UNICODE = 0x0004;

        private const int WHEEL_DELTA = 120;

        // Sensitive process blacklist (lowercase, executable name)
        private static readonly HashSet<string> SensitiveProcesses = new HashSet<string>(StringComparer.OrdinalIgnoreCase)
        {
            "consent.exe",
            "logonui.exe",
            "lockapp.exe",
            "credentialuibroker.exe",
            "taskmgr.exe",
            "secinit.exe",
            "winlogon.exe",
            "lsass.exe",
            "1password.exe",
            "bitwarden.exe",
            "keepass.exe",
            "keepassxc.exe",
            "lastpass.exe",
            "dashlane.exe",
            "enpass.exe",
            "roboform.exe",
            "nordpass.exe",
            "protonpass.exe",
        };

        private static string _dpiAwareness = "unaware";

        private delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);

        [StructLayout(LayoutKind.Sequential)]
        private struct RECT
        {
            public int Left;
            public int Top;
            public int Right;
            public int Bottom;
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct POINT
        {
            public int X;
            public int Y;
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct INPUT
        {
            public int type;
            public InputUnion U;
        }

        [StructLayout(LayoutKind.Explicit)]
        private struct InputUnion
        {
            [FieldOffset(0)]
            public MOUSEINPUT mi;
            [FieldOffset(0)]
            public KEYBDINPUT ki;
            [FieldOffset(0)]
            public HARDWAREINPUT hi;
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct MOUSEINPUT
        {
            public int dx;
            public int dy;
            public uint mouseData;
            public uint dwFlags;
            public uint time;
            public IntPtr dwExtraInfo;
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct KEYBDINPUT
        {
            public ushort wVk;
            public ushort wScan;
            public uint dwFlags;
            public uint time;
            public IntPtr dwExtraInfo;
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct HARDWAREINPUT
        {
            public uint uMsg;
            public ushort wParamL;
            public ushort wParamH;
        }

        [DllImport("user32.dll", SetLastError = true)]
        private static extern bool SetProcessDpiAwarenessContext(IntPtr dpiContext);

        [DllImport("shcore.dll")]
        private static extern int SetProcessDpiAwareness(int awareness);

        [DllImport("user32.dll")]
        private static extern bool SetProcessDPIAware();

        [DllImport("user32.dll")]
        private static extern int GetSystemMetrics(int nIndex);

        [DllImport("user32.dll")]
        private static extern bool EnumWindows(EnumWindowsProc lpEnumFunc, IntPtr lParam);

        [DllImport("user32.dll")]
        private static extern bool IsWindow(IntPtr hWnd);

        [DllImport("user32.dll")]
        private static extern bool IsWindowVisible(IntPtr hWnd);

        [DllImport("user32.dll")]
        private static extern bool IsIconic(IntPtr hWnd);

        [DllImport("user32.dll")]
        private static extern IntPtr GetForegroundWindow();

        [DllImport("user32.dll")]
        private static extern bool SetForegroundWindow(IntPtr hWnd);

        [DllImport("user32.dll")]
        private static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);

        [DllImport("user32.dll")]
        private static extern bool BringWindowToTop(IntPtr hWnd);

        [DllImport("user32.dll")]
        private static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint lpdwProcessId);

        [DllImport("kernel32.dll")]
        private static extern uint GetCurrentThreadId();

        [DllImport("user32.dll")]
        private static extern bool AttachThreadInput(uint idAttach, uint idAttachTo, bool fAttach);

        [DllImport("user32.dll", CharSet = CharSet.Unicode)]
        private static extern int GetWindowTextLength(IntPtr hWnd);

        [DllImport("user32.dll", CharSet = CharSet.Unicode)]
        private static extern int GetWindowText(IntPtr hWnd, StringBuilder lpString, int nMaxCount);

        [DllImport("user32.dll", CharSet = CharSet.Unicode)]
        private static extern int GetClassName(IntPtr hWnd, StringBuilder lpClassName, int nMaxCount);

        [DllImport("user32.dll")]
        private static extern bool GetWindowRect(IntPtr hWnd, out RECT lpRect);

        [DllImport("user32.dll", EntryPoint = "GetWindowLongPtr")]
        private static extern IntPtr GetWindowLongPtr64(IntPtr hWnd, int nIndex);

        [DllImport("user32.dll")]
        private static extern IntPtr WindowFromPoint(POINT point);

        [DllImport("user32.dll")]
        private static extern IntPtr GetAncestor(IntPtr hWnd, uint gaFlags);

        [DllImport("dwmapi.dll")]
        private static extern int DwmGetWindowAttribute(IntPtr hwnd, int dwAttribute, out int pvAttribute, int cbAttribute);

        [DllImport("dwmapi.dll")]
        private static extern int DwmGetWindowAttribute(IntPtr hwnd, int dwAttribute, out RECT pvAttribute, int cbAttribute);

        [DllImport("user32.dll", SetLastError = true)]
        private static extern uint SendInput(uint nInputs, INPUT[] pInputs, int cbSize);

        [STAThread]
        private static int Main(string[] args)
        {
            EnableDpiAwareness();

            Console.InputEncoding = new UTF8Encoding(false);
            Console.OutputEncoding = new UTF8Encoding(false);

            JavaScriptSerializer serializer = new JavaScriptSerializer();
            serializer.MaxJsonLength = 64 * 1024 * 1024;

            try
            {
                if (args != null && args.Length > 0)
                {
                    WriteError(serializer, "INVALID_USAGE", "Command-line arguments are disallowed; pass a single JSON request via stdin.");
                    return 2;
                }

                string rawInput = Console.In.ReadToEnd();
                if (string.IsNullOrWhiteSpace(rawInput))
                {
                    WriteError(serializer, "EMPTY_REQUEST", "Expected a JSON request object on stdin.");
                    return 2;
                }

                Dictionary<string, object> req = serializer.Deserialize<Dictionary<string, object>>(rawInput);
                if (req == null)
                {
                    WriteError(serializer, "INVALID_JSON", "Request must be a JSON object.");
                    return 2;
                }

                string op = GetString(req, "op", null);
                if (string.IsNullOrEmpty(op))
                {
                    WriteError(serializer, "MISSING_OP", "Request field 'op' is required.");
                    return 2;
                }

                Dictionary<string, object> response = Dispatch(op, req);
                Console.Out.WriteLine(serializer.Serialize(response));
                return 0;
            }
            catch (HelperException hex)
            {
                WriteError(serializer, hex.Code, hex.Message, hex.Details);
                return 1;
            }
            catch (Exception ex)
            {
                WriteError(serializer, "INTERNAL_ERROR", ex.Message);
                return 1;
            }
        }

        private static void EnableDpiAwareness()
        {
            try
            {
                if (SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2))
                {
                    _dpiAwareness = "per-monitor-v2";
                    return;
                }
            }
            catch
            {
                // Fallback for older Windows builds.
            }

            try
            {
                int hr = SetProcessDpiAwareness(2); // PROCESS_PER_MONITOR_DPI_AWARE
                if (hr == 0 || hr == unchecked((int)0x80070005)) // S_OK or E_ACCESSDENIED (already set)
                {
                    _dpiAwareness = "per-monitor";
                    return;
                }
            }
            catch
            {
                // Fallback to legacy system DPI awareness.
            }

            try
            {
                if (SetProcessDPIAware())
                {
                    _dpiAwareness = "system";
                    return;
                }
            }
            catch
            {
                // Ignore.
            }
            _dpiAwareness = "unaware";
        }

        private static Dictionary<string, object> Dispatch(string op, Dictionary<string, object> req)
        {
            switch (op)
            {
                case "self_test":
                    return HandleSelfTest();
                case "list_windows":
                    return HandleListWindows(req);
                case "screenshot":
                    return HandleScreenshot(req);
                case "ui_tree":
                    return HandleUiTree(req);
                case "focus_window":
                    return HandleFocusWindow(req);
                case "click":
                    return HandleClick(req);
                case "type":
                    return HandleType(req);
                case "hotkey":
                    return HandleHotkey(req);
                case "scroll":
                    return HandleScroll(req);
                default:
                    throw new HelperException("UNSUPPORTED_OP", "Unsupported operation: " + op);
            }
        }

        // ==================== Operations ====================

        private static Dictionary<string, object> HandleSelfTest()
        {
            Rectangle vs = GetVirtualScreen();
            List<Dictionary<string, object>> monitors = new List<Dictionary<string, object>>();
            Screen[] screens = Screen.AllScreens;
            for (int i = 0; i < screens.Length; i++)
            {
                Screen s = screens[i];
                monitors.Add(new Dictionary<string, object>
                {
                    { "index", i },
                    { "deviceName", s.DeviceName },
                    { "primary", s.Primary },
                    { "bounds", RectToDict(s.Bounds) },
                    { "workingArea", RectToDict(s.WorkingArea) },
                });
            }

            bool uiaOk = false;
            try
            {
                AutomationElement root = AutomationElement.RootElement;
                uiaOk = root != null;
            }
            catch
            {
                uiaOk = false;
            }

            Dictionary<string, object> res = new Dictionary<string, object>();
            res["ok"] = true;
            res["protocolVersion"] = ProtocolVersion;
            res["helper"] = "aether-desktop-cua";
            res["pid"] = Process.GetCurrentProcess().Id;
            res["dpiAwareness"] = _dpiAwareness;
            res["inputStructSize"] = Marshal.SizeOf(typeof(INPUT));
            res["virtualScreen"] = RectToDict(vs);
            res["monitors"] = monitors;
            res["uiAutomationAvailable"] = uiaOk;
            res["foregroundWindow"] = DescribeWindowSafe(GetForegroundWindow(), true);
            return res;
        }

        private static Dictionary<string, object> HandleListWindows(Dictionary<string, object> req)
        {
            bool includeMinimized = GetBool(req, "includeMinimized", false);
            int maxResults = ClampInt(GetInt(req, "maxResults", 50), 1, 200);
            string processFilter = GetString(req, "processName", null);
            string titleContains = GetString(req, "titleContains", null);

            IntPtr fg = GetForegroundWindow();
            List<Dictionary<string, object>> windows = new List<Dictionary<string, object>>();

            EnumWindows(delegate(IntPtr hWnd, IntPtr lParam)
            {
                if (windows.Count >= maxResults) return false;
                if (!IsWindowVisible(hWnd)) return true;
                if (IsWindowCloaked(hWnd)) return true;

                bool minimized = IsIconic(hWnd);
                if (minimized && !includeMinimized) return true;

                long exStyle = GetWindowLongPtr64(hWnd, GWL_EXSTYLE).ToInt64();
                string rawTitle = GetWindowTitle(hWnd);
                if ((exStyle & WS_EX_TOOLWINDOW) != 0 && string.IsNullOrWhiteSpace(rawTitle)) return true;
                if ((exStyle & WS_EX_NOACTIVATE) != 0 && string.IsNullOrWhiteSpace(rawTitle)) return true;

                Rectangle bounds = GetAccurateWindowBounds(hWnd);
                if (!minimized && (bounds.Width <= 0 || bounds.Height <= 0)) return true;

                Dictionary<string, object> info = DescribeWindow(hWnd, fg, true);
                if (info == null) return true;

                string procName = info["processName"] as string ?? "";
                if (!string.IsNullOrEmpty(processFilter))
                {
                    if (!MatchesProcessName(procName, processFilter)) return true;
                }

                if (!string.IsNullOrEmpty(titleContains))
                {
                    string displayTitle = info["title"] as string ?? "";
                    if (displayTitle.IndexOf(titleContains, StringComparison.OrdinalIgnoreCase) < 0) return true;
                }

                windows.Add(info);
                return true;
            }, IntPtr.Zero);

            Dictionary<string, object> res = new Dictionary<string, object>();
            res["ok"] = true;
            res["virtualScreen"] = RectToDict(GetVirtualScreen());
            res["foregroundWindow"] = DescribeWindowSafe(fg, true);
            res["count"] = windows.Count;
            res["windows"] = windows;
            return res;
        }

        private static Dictionary<string, object> HandleScreenshot(Dictionary<string, object> req)
        {
            string target = (GetString(req, "target", "primary") ?? "primary").Trim().ToLowerInvariant();
            string format = (GetString(req, "format", "png") ?? "png").Trim().ToLowerInvariant();
            if (format != "png" && format != "jpeg" && format != "jpg")
            {
                throw new HelperException("INVALID_FORMAT", "format must be 'png' or 'jpeg'.");
            }
            bool isJpeg = (format == "jpeg" || format == "jpg");
            int quality = ClampInt(GetInt(req, "quality", 80), 10, 100);
            int maxWidth = ClampInt(GetInt(req, "maxWidth", 1920), 0, 7680);
            int maxHeight = ClampInt(GetInt(req, "maxHeight", 1080), 0, 4320);

            Rectangle vs = GetVirtualScreen();
            Rectangle captureRect;
            Dictionary<string, object> targetWindowInfo = null;

            if (target == "primary")
            {
                captureRect = Screen.PrimaryScreen != null ? Screen.PrimaryScreen.Bounds : vs;
            }
            else if (target == "all")
            {
                captureRect = vs;
            }
            else if (target == "monitor")
            {
                int monitorIndex = GetInt(req, "monitorIndex", 0);
                Screen[] screens = Screen.AllScreens;
                if (monitorIndex < 0 || monitorIndex >= screens.Length)
                {
                    throw new HelperException("INVALID_MONITOR", "monitorIndex out of range (0.." + (screens.Length - 1) + ").");
                }
                captureRect = screens[monitorIndex].Bounds;
            }
            else if (target == "window")
            {
                IntPtr hWnd = ParseHwnd(req, "hwnd");
                if (hWnd == IntPtr.Zero || !IsWindow(hWnd))
                {
                    throw new HelperException("WINDOW_NOT_FOUND", "Target window handle is invalid or closed.");
                }
                targetWindowInfo = DescribeWindow(hWnd, GetForegroundWindow(), true);
                if (targetWindowInfo != null && (bool)targetWindowInfo["isSensitive"])
                {
                    throw new HelperException("SENSITIVE_WINDOW_BLOCKED", "Capturing a sensitive/protected window is blocked.");
                }
                if (IsIconic(hWnd))
                {
                    throw new HelperException("WINDOW_MINIMIZED", "Cannot capture a minimized window.");
                }
                captureRect = GetAccurateWindowBounds(hWnd);
                captureRect = Rectangle.Intersect(captureRect, vs);
                if (captureRect.Width <= 0 || captureRect.Height <= 0)
                {
                    throw new HelperException("WINDOW_OFFSCREEN", "Target window is outside the virtual screen.");
                }
            }
            else if (target == "region")
            {
                Dictionary<string, object> region = GetDict(req, "region");
                if (region == null)
                {
                    throw new HelperException("MISSING_REGION", "region {x, y, width, height} is required when target is 'region'.");
                }
                int rx = GetRequiredInt(region, "x");
                int ry = GetRequiredInt(region, "y");
                int rw = GetRequiredInt(region, "width");
                int rh = GetRequiredInt(region, "height");
                if (rw <= 0 || rh <= 0)
                {
                    throw new HelperException("INVALID_REGION", "region width and height must be positive.");
                }
                captureRect = new Rectangle(rx, ry, rw, rh);
                if (!vs.Contains(captureRect))
                {
                    throw new HelperException("REGION_OUT_OF_BOUNDS", "Capture region must lie within the virtual screen.");
                }
            }
            else
            {
                throw new HelperException("INVALID_TARGET", "target must be one of: primary, all, monitor, window, region.");
            }

            if (captureRect.Width <= 0 || captureRect.Height <= 0)
            {
                throw new HelperException("EMPTY_CAPTURE", "Resolved capture rectangle has zero area.");
            }

            byte[] encodedBytes;
            int outWidth;
            int outHeight;

            using (Bitmap rawBmp = new Bitmap(captureRect.Width, captureRect.Height, PixelFormat.Format32bppArgb))
            {
                using (Graphics g = Graphics.FromImage(rawBmp))
                {
                    g.CopyFromScreen(captureRect.Left, captureRect.Top, 0, 0, captureRect.Size, CopyPixelOperation.SourceCopy);
                }

                Bitmap outputBmp = rawBmp;
                Bitmap resizedBmp = null;
                try
                {
                    double scale = 1.0;
                    if (maxWidth > 0 && rawBmp.Width > maxWidth)
                    {
                        scale = Math.Min(scale, (double)maxWidth / rawBmp.Width);
                    }
                    if (maxHeight > 0 && rawBmp.Height > maxHeight)
                    {
                        scale = Math.Min(scale, (double)maxHeight / rawBmp.Height);
                    }

                    if (scale < 0.999)
                    {
                        int nw = Math.Max(1, (int)Math.Round(rawBmp.Width * scale));
                        int nh = Math.Max(1, (int)Math.Round(rawBmp.Height * scale));
                        resizedBmp = new Bitmap(nw, nh, PixelFormat.Format32bppArgb);
                        using (Graphics rg = Graphics.FromImage(resizedBmp))
                        {
                            rg.InterpolationMode = InterpolationMode.HighQualityBicubic;
                            rg.PixelOffsetMode = PixelOffsetMode.HighQuality;
                            rg.SmoothingMode = SmoothingMode.HighQuality;
                            rg.DrawImage(rawBmp, 0, 0, nw, nh);
                        }
                        outputBmp = resizedBmp;
                    }

                    outWidth = outputBmp.Width;
                    outHeight = outputBmp.Height;

                    using (MemoryStream ms = new MemoryStream())
                    {
                        if (isJpeg)
                        {
                            ImageCodecInfo jpegCodec = FindEncoder(ImageFormat.Jpeg);
                            if (jpegCodec != null)
                            {
                                EncoderParameters encParams = new EncoderParameters(1);
                                encParams.Param[0] = new EncoderParameter(System.Drawing.Imaging.Encoder.Quality, (long)quality);
                                outputBmp.Save(ms, jpegCodec, encParams);
                            }
                            else
                            {
                                outputBmp.Save(ms, ImageFormat.Jpeg);
                            }
                        }
                        else
                        {
                            outputBmp.Save(ms, ImageFormat.Png);
                        }
                        encodedBytes = ms.ToArray();
                    }
                }
                finally
                {
                    if (resizedBmp != null) resizedBmp.Dispose();
                }
            }

            string mimeType = isJpeg ? "image/jpeg" : "image/png";
            string dataUrl = "data:" + mimeType + ";base64," + Convert.ToBase64String(encodedBytes);

            Dictionary<string, object> res = new Dictionary<string, object>();
            res["ok"] = true;
            res["target"] = target;
            res["mimeType"] = mimeType;
            res["dataUrl"] = dataUrl;
            res["byteLength"] = encodedBytes.Length;
            res["virtualScreen"] = RectToDict(vs);
            res["captureRect"] = RectToDict(captureRect);
            res["imageSize"] = new Dictionary<string, object> { { "width", outWidth }, { "height", outHeight } };
            res["foregroundWindow"] = DescribeWindowSafe(GetForegroundWindow(), true);
            if (targetWindowInfo != null)
            {
                res["targetWindow"] = targetWindowInfo;
            }
            return res;
        }

        private static Dictionary<string, object> HandleUiTree(Dictionary<string, object> req)
        {
            IntPtr fg = GetForegroundWindow();
            IntPtr hWnd = req.ContainsKey("hwnd") && req["hwnd"] != null ? ParseHwnd(req, "hwnd") : fg;
            if (hWnd == IntPtr.Zero || !IsWindow(hWnd))
            {
                throw new HelperException("WINDOW_NOT_FOUND", "Target window handle is invalid or no foreground window is available.");
            }

            Dictionary<string, object> winInfo = DescribeWindow(hWnd, fg, true);
            if (winInfo != null && (bool)winInfo["isSensitive"])
            {
                throw new HelperException("SENSITIVE_WINDOW_BLOCKED", "Inspecting UI Automation tree of a sensitive/protected window is blocked.");
            }

            int maxDepth = ClampInt(GetInt(req, "maxDepth", 4), 1, 8);
            int maxNodes = ClampInt(GetInt(req, "maxNodes", 120), 1, 500);
            bool includeOffscreen = GetBool(req, "includeOffscreen", false);

            AutomationElement root;
            try
            {
                root = AutomationElement.FromHandle(hWnd);
            }
            catch (Exception ex)
            {
                throw new HelperException("UIA_FAILED", "Failed to attach UI Automation to target window: " + ex.Message);
            }

            if (root == null)
            {
                throw new HelperException("UIA_FAILED", "UI Automation returned null root element.");
            }

            int count = 0;
            bool truncated = false;
            Dictionary<string, object> tree = WalkUiElement(root, 0, maxDepth, maxNodes, includeOffscreen, ref count, ref truncated);

            Dictionary<string, object> res = new Dictionary<string, object>();
            res["ok"] = true;
            res["window"] = winInfo;
            res["foregroundWindow"] = DescribeWindowSafe(fg, true);
            res["nodeCount"] = count;
            res["truncated"] = truncated;
            res["tree"] = tree;
            return res;
        }

        private static Dictionary<string, object> WalkUiElement(
            AutomationElement element,
            int depth,
            int maxDepth,
            int maxNodes,
            bool includeOffscreen,
            ref int count,
            ref bool truncated)
        {
            if (count >= maxNodes)
            {
                truncated = true;
                return null;
            }

            AutomationElement.AutomationElementInformation cur;
            try
            {
                cur = element.Current;
            }
            catch
            {
                return null;
            }

            if (!includeOffscreen && depth > 0)
            {
                try
                {
                    if (cur.IsOffscreen) return null;
                }
                catch { }
            }

            count++;

            bool isPassword = false;
            try { isPassword = cur.IsPassword; } catch { }

            string controlType = "Unknown";
            try
            {
                if (cur.ControlType != null) controlType = cur.ControlType.ProgrammaticName;
            }
            catch { }

            string automationId = "";
            try { automationId = TruncateString(cur.AutomationId, 128); } catch { }

            string className = "";
            try { className = TruncateString(cur.ClassName, 128); } catch { }

            bool isEnabled = true;
            try { isEnabled = cur.IsEnabled; } catch { }

            bool isOffscreen = false;
            try { isOffscreen = cur.IsOffscreen; } catch { }

            string name = "";
            string value = null;

            if (isPassword)
            {
                name = "[REDACTED]";
                value = "[REDACTED]";
            }
            else
            {
                try { name = TruncateString(cur.Name, 200); } catch { }
                try
                {
                    object patternObj;
                    if (element.TryGetCurrentPattern(ValuePattern.Pattern, out patternObj))
                    {
                        ValuePattern vp = patternObj as ValuePattern;
                        if (vp != null)
                        {
                            string rawVal = vp.Current.Value;
                            if (rawVal != null) value = TruncateString(rawVal, 200);
                        }
                    }
                }
                catch { }
            }

            Dictionary<string, object> node = new Dictionary<string, object>();
            node["controlType"] = controlType;
            node["name"] = name;
            if (!string.IsNullOrEmpty(automationId)) node["automationId"] = automationId;
            if (!string.IsNullOrEmpty(className)) node["className"] = className;
            node["isEnabled"] = isEnabled;
            node["isOffscreen"] = isOffscreen;
            if (isPassword) node["isPassword"] = true;
            if (value != null) node["value"] = value;

            try
            {
                Rect rect = cur.BoundingRectangle;
                if (!rect.IsEmpty && !double.IsInfinity(rect.X) && !double.IsInfinity(rect.Y) && !double.IsNaN(rect.Width) && !double.IsNaN(rect.Height))
                {
                    node["bounds"] = new Dictionary<string, object>
                    {
                        { "x", (int)Math.Round(rect.X) },
                        { "y", (int)Math.Round(rect.Y) },
                        { "width", (int)Math.Round(rect.Width) },
                        { "height", (int)Math.Round(rect.Height) },
                    };
                }
            }
            catch { }

            if (depth < maxDepth && count < maxNodes)
            {
                List<Dictionary<string, object>> children = new List<Dictionary<string, object>>();
                try
                {
                    TreeWalker walker = TreeWalker.ControlViewWalker;
                    AutomationElement child = walker.GetFirstChild(element);
                    while (child != null)
                    {
                        if (count >= maxNodes)
                        {
                            truncated = true;
                            break;
                        }
                        Dictionary<string, object> childNode = WalkUiElement(child, depth + 1, maxDepth, maxNodes, includeOffscreen, ref count, ref truncated);
                        if (childNode != null) children.Add(childNode);
                        try
                        {
                            child = walker.GetNextSibling(child);
                        }
                        catch
                        {
                            break;
                        }
                    }
                }
                catch { }

                if (children.Count > 0)
                {
                    node["children"] = children;
                }
            }
            else if (depth >= maxDepth)
            {
                try
                {
                    if (TreeWalker.ControlViewWalker.GetFirstChild(element) != null)
                    {
                        truncated = true;
                    }
                }
                catch { }
            }

            return node;
        }

        private static Dictionary<string, object> HandleFocusWindow(Dictionary<string, object> req)
        {
            bool dryRun = GetBool(req, "dryRun", false);
            IntPtr hWnd = ParseHwnd(req, "hwnd");
            if (hWnd == IntPtr.Zero || !IsWindow(hWnd))
            {
                throw new HelperException("WINDOW_NOT_FOUND", "Target window handle is invalid or closed.");
            }

            IntPtr fg = GetForegroundWindow();
            Dictionary<string, object> targetInfo = DescribeWindow(hWnd, fg, true);
            if (targetInfo != null && (bool)targetInfo["isSensitive"])
            {
                throw new HelperException("SENSITIVE_WINDOW_BLOCKED", "Focusing a sensitive/protected window is blocked.");
            }

            if (dryRun)
            {
                return new Dictionary<string, object>
                {
                    { "ok", true },
                    { "dryRun", true },
                    { "op", "focus_window" },
                    { "targetWindow", targetInfo },
                    { "foregroundWindow", DescribeWindowSafe(fg, true) },
                };
            }

            if (IsIconic(hWnd))
            {
                ShowWindow(hWnd, SW_RESTORE);
            }

            uint dummyPid;
            uint fgThread = fg != IntPtr.Zero ? GetWindowThreadProcessId(fg, out dummyPid) : 0;
            uint targetThread = GetWindowThreadProcessId(hWnd, out dummyPid);
            uint currentThread = GetCurrentThreadId();
            bool attachedFg = false;
            bool attachedTarget = false;

            try
            {
                if (fgThread != 0 && fgThread != currentThread)
                {
                    attachedFg = AttachThreadInput(currentThread, fgThread, true);
                }
                if (targetThread != 0 && targetThread != currentThread && targetThread != fgThread)
                {
                    attachedTarget = AttachThreadInput(currentThread, targetThread, true);
                }
                BringWindowToTop(hWnd);
                SetForegroundWindow(hWnd);
            }
            finally
            {
                if (attachedTarget) AttachThreadInput(currentThread, targetThread, false);
                if (attachedFg) AttachThreadInput(currentThread, fgThread, false);
            }

            IntPtr newFg = GetForegroundWindow();
            return new Dictionary<string, object>
            {
                { "ok", true },
                { "dryRun", false },
                { "op", "focus_window" },
                { "focused", newFg == hWnd },
                { "targetWindow", DescribeWindow(hWnd, newFg, true) },
                { "foregroundWindow", DescribeWindowSafe(newFg, true) },
            };
        }

        private static Dictionary<string, object> HandleClick(Dictionary<string, object> req)
        {
            bool dryRun = GetBool(req, "dryRun", false);
            int x = GetRequiredInt(req, "x");
            int y = GetRequiredInt(req, "y");
            string button = (GetString(req, "button", "left") ?? "left").Trim().ToLowerInvariant();
            int clickCount = GetInt(req, "clickCount", 1);
            List<string> modifiers = GetStringList(req, "modifiers");

            if (button != "left" && button != "right" && button != "middle")
            {
                throw new HelperException("INVALID_BUTTON", "button must be 'left', 'right', or 'middle'.");
            }
            if (clickCount < 1 || clickCount > 3)
            {
                throw new HelperException("INVALID_CLICK_COUNT", "clickCount must be between 1 and 3.");
            }

            Rectangle vs = GetVirtualScreen();
            EnsurePointInVirtualScreen(x, y, vs);

            IntPtr fg = GetForegroundWindow();
            Dictionary<string, object> fgInfo = DescribeWindowSafe(fg, true);
            EnsureWindowNotSensitive(fgInfo, "foreground");

            IntPtr ptHwnd = WindowFromPoint(new POINT { X = x, Y = y });
            if (ptHwnd != IntPtr.Zero)
            {
                IntPtr rootHwnd = GetAncestor(ptHwnd, GA_ROOT);
                if (rootHwnd != IntPtr.Zero) ptHwnd = rootHwnd;
            }
            Dictionary<string, object> ptInfo = DescribeWindowSafe(ptHwnd, true);
            EnsureWindowNotSensitive(ptInfo, "target point");

            List<ushort> modifierVks = new List<ushort>();
            foreach (string mod in modifiers)
            {
                ushort vk = ResolveVirtualKey(mod);
                if (!IsModifierVk(vk))
                {
                    throw new HelperException("INVALID_MODIFIER", "Unsupported modifier key: " + mod);
                }
                if (!modifierVks.Contains(vk)) modifierVks.Add(vk);
            }

            int absX = NormalizeVirtualX(x, vs);
            int absY = NormalizeVirtualY(y, vs);

            if (dryRun)
            {
                return new Dictionary<string, object>
                {
                    { "ok", true },
                    { "dryRun", true },
                    { "op", "click" },
                    { "x", x },
                    { "y", y },
                    { "button", button },
                    { "clickCount", clickCount },
                    { "modifiers", modifiers },
                    { "normalizedAbsolute", new Dictionary<string, object> { { "x", absX }, { "y", absY } } },
                    { "virtualScreen", RectToDict(vs) },
                    { "targetWindow", ptInfo },
                    { "foregroundWindow", fgInfo },
                };
            }

            uint downFlag = button == "right" ? MOUSEEVENTF_RIGHTDOWN : (button == "middle" ? MOUSEEVENTF_MIDDLEDOWN : MOUSEEVENTF_LEFTDOWN);
            uint upFlag = button == "right" ? MOUSEEVENTF_RIGHTUP : (button == "middle" ? MOUSEEVENTF_MIDDLEUP : MOUSEEVENTF_LEFTUP);

            List<ushort> pressedModifiers = new List<ushort>();
            try
            {
                SendMouseMoveAbsolute(absX, absY);
                foreach (ushort vk in modifierVks)
                {
                    SendKeyVk(vk, false);
                    pressedModifiers.Add(vk);
                }

                for (int i = 0; i < clickCount; i++)
                {
                    INPUT[] clickInputs = new INPUT[2];
                    clickInputs[0] = MakeMouseInput(absX, absY, 0, downFlag | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK);
                    clickInputs[1] = MakeMouseInput(absX, absY, 0, upFlag | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK);
                    SendInputsChecked(clickInputs);
                }
            }
            finally
            {
                ReleaseKeysReverse(pressedModifiers);
            }

            return new Dictionary<string, object>
            {
                { "ok", true },
                { "dryRun", false },
                { "op", "click" },
                { "x", x },
                { "y", y },
                { "button", button },
                { "clickCount", clickCount },
                { "targetWindow", ptInfo },
                { "foregroundWindow", DescribeWindowSafe(GetForegroundWindow(), true) },
            };
        }

        private static Dictionary<string, object> HandleType(Dictionary<string, object> req)
        {
            bool dryRun = GetBool(req, "dryRun", false);
            string text = GetString(req, "text", null);
            bool submit = GetBool(req, "submit", false);

            if (text == null || text.Length == 0)
            {
                throw new HelperException("EMPTY_TEXT", "text must be a non-empty string.");
            }
            if (text.Length > 4000)
            {
                throw new HelperException("TEXT_TOO_LONG", "text length exceeds maximum limit of 4000 characters.");
            }

            IntPtr fg = GetForegroundWindow();
            Dictionary<string, object> fgInfo = DescribeWindowSafe(fg, true);
            EnsureWindowNotSensitive(fgInfo, "foreground");

            if (dryRun)
            {
                return new Dictionary<string, object>
                {
                    { "ok", true },
                    { "dryRun", true },
                    { "op", "type" },
                    { "utf16Length", text.Length },
                    { "submit", submit },
                    { "foregroundWindow", fgInfo },
                };
            }

            List<INPUT> batch = new List<INPUT>(text.Length * 2 + 2);
            for (int i = 0; i < text.Length; i++)
            {
                char ch = text[i];
                if (ch == '\r') continue;
                if (ch == '\n')
                {
                    batch.Add(MakeKeyVkInput(0x0D, false)); // VK_RETURN
                    batch.Add(MakeKeyVkInput(0x0D, true));
                }
                else if (ch == '\t')
                {
                    batch.Add(MakeKeyVkInput(0x09, false)); // VK_TAB
                    batch.Add(MakeKeyVkInput(0x09, true));
                }
                else
                {
                    batch.Add(MakeUnicodeKeyInput(ch, false));
                    batch.Add(MakeUnicodeKeyInput(ch, true));
                }
            }

            if (submit)
            {
                batch.Add(MakeKeyVkInput(0x0D, false));
                batch.Add(MakeKeyVkInput(0x0D, true));
            }

            if (batch.Count > 0)
            {
                SendInputsChecked(batch.ToArray());
            }

            return new Dictionary<string, object>
            {
                { "ok", true },
                { "dryRun", false },
                { "op", "type" },
                { "utf16Length", text.Length },
                { "submit", submit },
                { "foregroundWindow", DescribeWindowSafe(GetForegroundWindow(), true) },
            };
        }

        private static Dictionary<string, object> HandleHotkey(Dictionary<string, object> req)
        {
            bool dryRun = GetBool(req, "dryRun", false);
            List<string> rawKeys = GetStringList(req, "keys");
            if (rawKeys.Count == 0 || rawKeys.Count > 6)
            {
                throw new HelperException("INVALID_HOTKEY", "keys must be a non-empty array of 1..6 key names.");
            }

            List<string> normalizedNames = new List<string>();
            List<ushort> modifierVks = new List<ushort>();
            List<ushort> regularVks = new List<ushort>();

            foreach (string raw in rawKeys)
            {
                string canonical = CanonicalKeyName(raw);
                ushort vk = ResolveVirtualKey(canonical);
                normalizedNames.Add(canonical);
                if (IsModifierVk(vk))
                {
                    if (!modifierVks.Contains(vk)) modifierVks.Add(vk);
                }
                else
                {
                    regularVks.Add(vk);
                }
            }

            if (IsBlockedHotkey(normalizedNames))
            {
                throw new HelperException("BLOCKED_HOTKEY", "Dangerous system hotkey is blocked: " + string.Join("+", normalizedNames.ToArray()));
            }

            IntPtr fg = GetForegroundWindow();
            Dictionary<string, object> fgInfo = DescribeWindowSafe(fg, true);
            EnsureWindowNotSensitive(fgInfo, "foreground");

            if (dryRun)
            {
                List<int> vkInts = new List<int>();
                foreach (ushort m in modifierVks) vkInts.Add(m);
                foreach (ushort r in regularVks) vkInts.Add(r);

                return new Dictionary<string, object>
                {
                    { "ok", true },
                    { "dryRun", true },
                    { "op", "hotkey" },
                    { "normalizedKeys", normalizedNames },
                    { "virtualKeys", vkInts },
                    { "foregroundWindow", fgInfo },
                };
            }

            List<ushort> pressedModifiers = new List<ushort>();
            try
            {
                foreach (ushort modVk in modifierVks)
                {
                    SendKeyVk(modVk, false);
                    pressedModifiers.Add(modVk);
                }

                if (regularVks.Count > 0)
                {
                    foreach (ushort keyVk in regularVks)
                    {
                        SendKeyVk(keyVk, false);
                        SendKeyVk(keyVk, true);
                    }
                }
            }
            finally
            {
                ReleaseKeysReverse(pressedModifiers);
            }

            return new Dictionary<string, object>
            {
                { "ok", true },
                { "dryRun", false },
                { "op", "hotkey" },
                { "normalizedKeys", normalizedNames },
                { "foregroundWindow", DescribeWindowSafe(GetForegroundWindow(), true) },
            };
        }

        private static Dictionary<string, object> HandleScroll(Dictionary<string, object> req)
        {
            bool dryRun = GetBool(req, "dryRun", false);
            int deltaY = GetInt(req, "deltaY", 0);
            int deltaX = GetInt(req, "deltaX", 0);

            if (deltaX == 0 && deltaY == 0)
            {
                throw new HelperException("EMPTY_SCROLL", "At least one of deltaX or deltaY must be non-zero.");
            }
            if (Math.Abs(deltaY) > 10000 || Math.Abs(deltaX) > 10000)
            {
                throw new HelperException("SCROLL_OUT_OF_RANGE", "deltaX and deltaY must be within -10000..10000.");
            }

            bool hasCoords = req.ContainsKey("x") && req["x"] != null && req.ContainsKey("y") && req["y"] != null;
            Rectangle vs = GetVirtualScreen();
            int? targetX = null;
            int? targetY = null;
            Dictionary<string, object> targetInfo = null;

            IntPtr fg = GetForegroundWindow();
            Dictionary<string, object> fgInfo = DescribeWindowSafe(fg, true);
            EnsureWindowNotSensitive(fgInfo, "foreground");

            if (hasCoords)
            {
                int x = GetRequiredInt(req, "x");
                int y = GetRequiredInt(req, "y");
                EnsurePointInVirtualScreen(x, y, vs);
                targetX = x;
                targetY = y;

                IntPtr ptHwnd = WindowFromPoint(new POINT { X = x, Y = y });
                if (ptHwnd != IntPtr.Zero)
                {
                    IntPtr rootHwnd = GetAncestor(ptHwnd, GA_ROOT);
                    if (rootHwnd != IntPtr.Zero) ptHwnd = rootHwnd;
                }
                targetInfo = DescribeWindowSafe(ptHwnd, true);
                EnsureWindowNotSensitive(targetInfo, "target point");
            }

            if (dryRun)
            {
                Dictionary<string, object> dryRes = new Dictionary<string, object>
                {
                    { "ok", true },
                    { "dryRun", true },
                    { "op", "scroll" },
                    { "deltaX", deltaX },
                    { "deltaY", deltaY },
                    { "foregroundWindow", fgInfo },
                };
                if (targetX.HasValue && targetY.HasValue)
                {
                    dryRes["x"] = targetX.Value;
                    dryRes["y"] = targetY.Value;
                    dryRes["targetWindow"] = targetInfo;
                }
                return dryRes;
            }

            if (targetX.HasValue && targetY.HasValue)
            {
                SendMouseMoveAbsolute(NormalizeVirtualX(targetX.Value, vs), NormalizeVirtualY(targetY.Value, vs));
            }

            List<INPUT> inputs = new List<INPUT>();
            if (deltaY != 0)
            {
                // Positive deltaY scrolls down (negative Win32 wheel delta) to match browser_scroll convention.
                int wheelDelta = -deltaY;
                if (Math.Abs(wheelDelta) < WHEEL_DELTA)
                {
                    wheelDelta = wheelDelta > 0 ? WHEEL_DELTA : -WHEEL_DELTA;
                }
                inputs.Add(MakeMouseInput(0, 0, unchecked((uint)wheelDelta), MOUSEEVENTF_WHEEL));
            }
            if (deltaX != 0)
            {
                int hWheelDelta = deltaX;
                if (Math.Abs(hWheelDelta) < WHEEL_DELTA)
                {
                    hWheelDelta = hWheelDelta > 0 ? WHEEL_DELTA : -WHEEL_DELTA;
                }
                inputs.Add(MakeMouseInput(0, 0, unchecked((uint)hWheelDelta), MOUSEEVENTF_HWHEEL));
            }

            SendInputsChecked(inputs.ToArray());

            Dictionary<string, object> res = new Dictionary<string, object>
            {
                { "ok", true },
                { "dryRun", false },
                { "op", "scroll" },
                { "deltaX", deltaX },
                { "deltaY", deltaY },
                { "foregroundWindow", DescribeWindowSafe(GetForegroundWindow(), true) },
            };
            if (targetX.HasValue && targetY.HasValue)
            {
                res["x"] = targetX.Value;
                res["y"] = targetY.Value;
                res["targetWindow"] = targetInfo;
            }
            return res;
        }

        // ==================== Win32 & Input Helpers ====================

        private static Rectangle GetVirtualScreen()
        {
            int x = GetSystemMetrics(SM_XVIRTUALSCREEN);
            int y = GetSystemMetrics(SM_YVIRTUALSCREEN);
            int w = GetSystemMetrics(SM_CXVIRTUALSCREEN);
            int h = GetSystemMetrics(SM_CYVIRTUALSCREEN);
            return new Rectangle(x, y, w, h);
        }

        private static void EnsurePointInVirtualScreen(int x, int y, Rectangle vs)
        {
            if (x < vs.Left || x >= vs.Right || y < vs.Top || y >= vs.Bottom)
            {
                throw new HelperException(
                    "COORDINATE_OUT_OF_BOUNDS",
                    string.Format("Coordinate ({0}, {1}) is outside virtual screen ({2}, {3}, {4}x{5}).", x, y, vs.Left, vs.Top, vs.Width, vs.Height));
            }
        }

        private static int NormalizeVirtualX(int x, Rectangle vs)
        {
            int denom = Math.Max(1, vs.Width - 1);
            return (int)Math.Round(((double)(x - vs.Left) * 65535.0) / denom);
        }

        private static int NormalizeVirtualY(int y, Rectangle vs)
        {
            int denom = Math.Max(1, vs.Height - 1);
            return (int)Math.Round(((double)(y - vs.Top) * 65535.0) / denom);
        }

        private static void SendMouseMoveAbsolute(int absX, int absY)
        {
            INPUT[] move = new INPUT[1];
            move[0] = MakeMouseInput(absX, absY, 0, MOUSEEVENTF_MOVE | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK);
            SendInputsChecked(move);
        }

        private static void SendKeyVk(ushort vk, bool keyUp)
        {
            INPUT[] input = new INPUT[1];
            input[0] = MakeKeyVkInput(vk, keyUp);
            SendInputsChecked(input);
        }

        private static void ReleaseKeysReverse(List<ushort> pressed)
        {
            for (int i = pressed.Count - 1; i >= 0; i--)
            {
                try
                {
                    INPUT[] up = new INPUT[1];
                    up[0] = MakeKeyVkInput(pressed[i], true);
                    SendInput(1, up, Marshal.SizeOf(typeof(INPUT)));
                }
                catch { }
            }
        }

        private static INPUT MakeMouseInput(int dx, int dy, uint mouseData, uint flags)
        {
            INPUT input = new INPUT();
            input.type = INPUT_MOUSE;
            input.U.mi = new MOUSEINPUT
            {
                dx = dx,
                dy = dy,
                mouseData = mouseData,
                dwFlags = flags,
                time = 0,
                dwExtraInfo = IntPtr.Zero,
            };
            return input;
        }

        private static INPUT MakeKeyVkInput(ushort vk, bool keyUp)
        {
            uint flags = keyUp ? KEYEVENTF_KEYUP : 0;
            if (IsExtendedVk(vk)) flags |= KEYEVENTF_EXTENDEDKEY;
            INPUT input = new INPUT();
            input.type = INPUT_KEYBOARD;
            input.U.ki = new KEYBDINPUT
            {
                wVk = vk,
                wScan = 0,
                dwFlags = flags,
                time = 0,
                dwExtraInfo = IntPtr.Zero,
            };
            return input;
        }

        private static INPUT MakeUnicodeKeyInput(char ch, bool keyUp)
        {
            uint flags = KEYEVENTF_UNICODE | (keyUp ? KEYEVENTF_KEYUP : 0);
            INPUT input = new INPUT();
            input.type = INPUT_KEYBOARD;
            input.U.ki = new KEYBDINPUT
            {
                wVk = 0,
                wScan = (ushort)ch,
                dwFlags = flags,
                time = 0,
                dwExtraInfo = IntPtr.Zero,
            };
            return input;
        }

        private static void SendInputsChecked(INPUT[] inputs)
        {
            if (inputs == null || inputs.Length == 0) return;
            uint sent = SendInput((uint)inputs.Length, inputs, Marshal.SizeOf(typeof(INPUT)));
            if (sent != inputs.Length)
            {
                int err = Marshal.GetLastWin32Error();
                throw new HelperException("SEND_INPUT_FAILED", "SendInput failed (sent=" + sent + "/" + inputs.Length + ", win32=" + err + ").");
            }
        }

        // ==================== Window & Sensitivity Helpers ====================

        private static bool IsWindowCloaked(IntPtr hWnd)
        {
            try
            {
                int cloaked = 0;
                int hr = DwmGetWindowAttribute(hWnd, DWMWA_CLOAKED, out cloaked, sizeof(int));
                return hr == 0 && cloaked != 0;
            }
            catch
            {
                return false;
            }
        }

        private static Rectangle GetAccurateWindowBounds(IntPtr hWnd)
        {
            RECT rect;
            try
            {
                int hr = DwmGetWindowAttribute(hWnd, DWMWA_EXTENDED_FRAME_BOUNDS, out rect, Marshal.SizeOf(typeof(RECT)));
                if (hr == 0 && rect.Right > rect.Left && rect.Bottom > rect.Top)
                {
                    return new Rectangle(rect.Left, rect.Top, rect.Right - rect.Left, rect.Bottom - rect.Top);
                }
            }
            catch { }

            if (GetWindowRect(hWnd, out rect))
            {
                return new Rectangle(rect.Left, rect.Top, Math.Max(0, rect.Right - rect.Left), Math.Max(0, rect.Bottom - rect.Top));
            }
            return Rectangle.Empty;
        }

        private static string GetWindowTitle(IntPtr hWnd)
        {
            int len = GetWindowTextLength(hWnd);
            if (len <= 0) return "";
            StringBuilder sb = new StringBuilder(Math.Min(len + 1, 512));
            GetWindowText(hWnd, sb, sb.Capacity);
            return sb.ToString();
        }

        private static string GetWindowClassName(IntPtr hWnd)
        {
            StringBuilder sb = new StringBuilder(256);
            GetClassName(hWnd, sb, sb.Capacity);
            return sb.ToString();
        }

        private static string GetProcessNameSafe(uint pid)
        {
            if (pid == 0) return "";
            try
            {
                using (Process p = Process.GetProcessById((int)pid))
                {
                    string name = p.ProcessName;
                    if (string.IsNullOrEmpty(name)) return "";
                    return name.EndsWith(".exe", StringComparison.OrdinalIgnoreCase) ? name : (name + ".exe");
                }
            }
            catch
            {
                return "";
            }
        }

        private static bool IsSensitiveProcess(string processName)
        {
            if (string.IsNullOrEmpty(processName)) return false;
            string lower = processName.Trim().ToLowerInvariant();
            if (!lower.EndsWith(".exe")) lower = lower + ".exe";
            if (SensitiveProcesses.Contains(lower)) return true;
            if (lower.StartsWith("keepass")) return true;
            return false;
        }

        private static bool MatchesProcessName(string actualProcess, string filter)
        {
            string a = (actualProcess ?? "").Trim().ToLowerInvariant();
            string f = (filter ?? "").Trim().ToLowerInvariant();
            if (a.EndsWith(".exe")) a = a.Substring(0, a.Length - 4);
            if (f.EndsWith(".exe")) f = f.Substring(0, f.Length - 4);
            return a == f;
        }

        private static Dictionary<string, object> DescribeWindowSafe(IntPtr hWnd, bool redactSensitiveTitle)
        {
            if (hWnd == IntPtr.Zero || !IsWindow(hWnd)) return null;
            return DescribeWindow(hWnd, GetForegroundWindow(), redactSensitiveTitle);
        }

        private static Dictionary<string, object> DescribeWindow(IntPtr hWnd, IntPtr fgHwnd, bool redactSensitiveTitle)
        {
            uint pid;
            GetWindowThreadProcessId(hWnd, out pid);
            string processName = GetProcessNameSafe(pid);
            bool sensitive = IsSensitiveProcess(processName);
            string title = GetWindowTitle(hWnd);
            if (sensitive && redactSensitiveTitle)
            {
                title = "[REDACTED]";
            }
            string className = GetWindowClassName(hWnd);
            Rectangle bounds = GetAccurateWindowBounds(hWnd);

            return new Dictionary<string, object>
            {
                { "hwnd", hWnd.ToInt64() },
                { "hwndHex", "0x" + hWnd.ToInt64().ToString("X") },
                { "pid", (int)pid },
                { "processName", processName },
                { "title", title },
                { "className", className },
                { "bounds", RectToDict(bounds) },
                { "isForeground", hWnd == fgHwnd },
                { "isMinimized", IsIconic(hWnd) },
                { "isSensitive", sensitive },
            };
        }

        private static void EnsureWindowNotSensitive(Dictionary<string, object> winInfo, string label)
        {
            if (winInfo != null && winInfo.ContainsKey("isSensitive") && (bool)winInfo["isSensitive"])
            {
                string proc = winInfo.ContainsKey("processName") ? (winInfo["processName"] as string ?? "unknown") : "unknown";
                throw new HelperException("SENSITIVE_WINDOW_BLOCKED", "Action blocked because " + label + " window belongs to sensitive process: " + proc);
            }
        }

        // ==================== Hotkey & Key Mapping ====================

        private static string CanonicalKeyName(string raw)
        {
            string k = (raw ?? "").Trim().ToLowerInvariant();
            switch (k)
            {
                case "ctrl":
                case "control":
                case "lctrl":
                case "lcontrol":
                case "rctrl":
                case "rcontrol":
                    return "ctrl";
                case "alt":
                case "menu":
                case "lalt":
                case "ralt":
                    return "alt";
                case "shift":
                case "lshift":
                case "rshift":
                    return "shift";
                case "win":
                case "windows":
                case "meta":
                case "super":
                case "cmd":
                case "lwin":
                case "rwin":
                    return "win";
                case "del":
                case "delete":
                    return "delete";
                case "esc":
                case "escape":
                    return "escape";
                case "enter":
                case "return":
                    return "enter";
                case "back":
                case "backspace":
                    return "backspace";
                case "ins":
                case "insert":
                    return "insert";
                case "pgup":
                case "pageup":
                    return "pageup";
                case "pgdn":
                case "pagedown":
                    return "pagedown";
                case "arrowup":
                case "up":
                    return "up";
                case "arrowdown":
                case "down":
                    return "down";
                case "arrowleft":
                case "left":
                    return "left";
                case "arrowright":
                case "right":
                    return "right";
                case " ":
                case "space":
                case "spacebar":
                    return "space";
                default:
                    return k;
            }
        }

        private static bool IsBlockedHotkey(List<string> normalizedKeys)
        {
            HashSet<string> set = new HashSet<string>(normalizedKeys, StringComparer.OrdinalIgnoreCase);
            bool ctrl = set.Contains("ctrl");
            bool alt = set.Contains("alt");
            bool shift = set.Contains("shift");
            bool win = set.Contains("win");

            if (ctrl && alt && set.Contains("delete")) return true;
            if (ctrl && shift && set.Contains("escape")) return true;
            if (win && set.Contains("l")) return true;
            if (win && set.Contains("r")) return true;
            if (win && set.Contains("x")) return true;
            if (win && set.Contains("u")) return true;
            return false;
        }

        private static bool IsModifierVk(ushort vk)
        {
            return vk == 0x11 || vk == 0x12 || vk == 0x10 || vk == 0x5B || vk == 0x5C;
        }

        private static bool IsExtendedVk(ushort vk)
        {
            return vk == 0x21 || vk == 0x22 || vk == 0x23 || vk == 0x24 ||
                   vk == 0x25 || vk == 0x26 || vk == 0x27 || vk == 0x28 ||
                   vk == 0x2D || vk == 0x2E || vk == 0x5B || vk == 0x5C;
        }

        private static ushort ResolveVirtualKey(string rawName)
        {
            string k = CanonicalKeyName(rawName);
            if (k.Length == 1)
            {
                char c = k[0];
                if (c >= 'a' && c <= 'z') return (ushort)(0x41 + (c - 'a'));
                if (c >= '0' && c <= '9') return (ushort)(0x30 + (c - '0'));
                switch (c)
                {
                    case '-': return 0xBD;
                    case '=': return 0xBB;
                    case '[': return 0xDB;
                    case ']': return 0xDD;
                    case '\\': return 0xDC;
                    case ';': return 0xBA;
                    case '\'': return 0xDE;
                    case ',': return 0xBC;
                    case '.': return 0xBE;
                    case '/': return 0xBF;
                    case '`': return 0xC0;
                }
            }

            if (k.StartsWith("f") && k.Length >= 2 && k.Length <= 3)
            {
                int fn;
                if (int.TryParse(k.Substring(1), out fn) && fn >= 1 && fn <= 24)
                {
                    return (ushort)(0x70 + (fn - 1));
                }
            }

            switch (k)
            {
                case "ctrl": return 0x11;      // VK_CONTROL
                case "alt": return 0x12;       // VK_MENU
                case "shift": return 0x10;     // VK_SHIFT
                case "win": return 0x5B;       // VK_LWIN
                case "enter": return 0x0D;     // VK_RETURN
                case "tab": return 0x09;       // VK_TAB
                case "escape": return 0x1B;    // VK_ESCAPE
                case "space": return 0x20;     // VK_SPACE
                case "backspace": return 0x08; // VK_BACK
                case "delete": return 0x2E;    // VK_DELETE
                case "insert": return 0x2D;    // VK_INSERT
                case "home": return 0x24;      // VK_HOME
                case "end": return 0x23;       // VK_END
                case "pageup": return 0x21;    // VK_PRIOR
                case "pagedown": return 0x22;  // VK_NEXT
                case "left": return 0x25;      // VK_LEFT
                case "up": return 0x26;        // VK_UP
                case "right": return 0x27;     // VK_RIGHT
                case "down": return 0x28;      // VK_DOWN
                case "capslock": return 0x14;  // VK_CAPITAL
                case "printscreen": return 0x2C; // VK_SNAPSHOT
                case "pause": return 0x13;     // VK_PAUSE
                default:
                    throw new HelperException("INVALID_KEY", "Unsupported key name: " + rawName);
            }
        }

        // ==================== Serialization & Argument Parsing ====================

        private static ImageCodecInfo FindEncoder(ImageFormat format)
        {
            ImageCodecInfo[] codecs = ImageCodecInfo.GetImageEncoders();
            foreach (ImageCodecInfo codec in codecs)
            {
                if (codec.FormatID == format.Guid) return codec;
            }
            return null;
        }

        private static Dictionary<string, object> RectToDict(Rectangle r)
        {
            return new Dictionary<string, object>
            {
                { "x", r.Left },
                { "y", r.Top },
                { "width", r.Width },
                { "height", r.Height },
            };
        }

        private static string TruncateString(string value, int maxLen)
        {
            if (string.IsNullOrEmpty(value)) return "";
            if (value.Length <= maxLen) return value;
            return value.Substring(0, maxLen);
        }

        private static string GetString(Dictionary<string, object> dict, string key, string fallback)
        {
            object val;
            if (!dict.TryGetValue(key, out val) || val == null) return fallback;
            return Convert.ToString(val);
        }

        private static bool GetBool(Dictionary<string, object> dict, string key, bool fallback)
        {
            object val;
            if (!dict.TryGetValue(key, out val) || val == null) return fallback;
            if (val is bool) return (bool)val;
            bool parsed;
            if (bool.TryParse(Convert.ToString(val), out parsed)) return parsed;
            return fallback;
        }

        private static int GetInt(Dictionary<string, object> dict, string key, int fallback)
        {
            object val;
            if (!dict.TryGetValue(key, out val) || val == null) return fallback;
            try { return Convert.ToInt32(val); } catch { return fallback; }
        }

        private static int GetRequiredInt(Dictionary<string, object> dict, string key)
        {
            object val;
            if (!dict.TryGetValue(key, out val) || val == null)
            {
                throw new HelperException("MISSING_PARAM", "Required integer parameter missing: " + key);
            }
            try { return Convert.ToInt32(val); }
            catch
            {
                throw new HelperException("INVALID_PARAM", "Parameter '" + key + "' must be an integer.");
            }
        }

        private static Dictionary<string, object> GetDict(Dictionary<string, object> dict, string key)
        {
            object val;
            if (!dict.TryGetValue(key, out val) || val == null) return null;
            return val as Dictionary<string, object>;
        }

        private static List<string> GetStringList(Dictionary<string, object> dict, string key)
        {
            List<string> list = new List<string>();
            object val;
            if (!dict.TryGetValue(key, out val) || val == null) return list;
            object[] arr = val as object[];
            if (arr != null)
            {
                foreach (object item in arr)
                {
                    if (item != null)
                    {
                        string s = Convert.ToString(item).Trim();
                        if (s.Length > 0) list.Add(s);
                    }
                }
                return list;
            }
            System.Collections.ArrayList al = val as System.Collections.ArrayList;
            if (al != null)
            {
                foreach (object item in al)
                {
                    if (item != null)
                    {
                        string s = Convert.ToString(item).Trim();
                        if (s.Length > 0) list.Add(s);
                    }
                }
            }
            return list;
        }

        private static IntPtr ParseHwnd(Dictionary<string, object> dict, string key)
        {
            object val;
            if (!dict.TryGetValue(key, out val) || val == null)
            {
                throw new HelperException("MISSING_PARAM", "Required window handle parameter missing: " + key);
            }
            if (val is int) return new IntPtr((int)val);
            if (val is long) return new IntPtr((long)val);
            if (val is decimal) return new IntPtr((long)(decimal)val);
            string str = Convert.ToString(val).Trim();
            long parsed;
            if (str.StartsWith("0x", StringComparison.OrdinalIgnoreCase))
            {
                if (long.TryParse(str.Substring(2), System.Globalization.NumberStyles.HexNumber, null, out parsed))
                {
                    return new IntPtr(parsed);
                }
            }
            else if (long.TryParse(str, out parsed))
            {
                return new IntPtr(parsed);
            }
            throw new HelperException("INVALID_HWND", "Invalid window handle: " + str);
        }

        private static int ClampInt(int value, int min, int max)
        {
            if (value < min) return min;
            if (value > max) return max;
            return value;
        }

        private static void WriteError(JavaScriptSerializer serializer, string code, string message, Dictionary<string, object> details = null)
        {
            Dictionary<string, object> err = new Dictionary<string, object>
            {
                { "ok", false },
                { "code", code },
                { "error", message },
            };
            if (details != null) err["details"] = details;
            Console.Out.WriteLine(serializer.Serialize(err));
        }

        private sealed class HelperException : Exception
        {
            public readonly string Code;
            public readonly Dictionary<string, object> Details;

            public HelperException(string code, string message, Dictionary<string, object> details = null)
                : base(message)
            {
                Code = code;
                Details = details;
            }
        }
    }
}

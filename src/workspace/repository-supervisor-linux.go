//go:build linux

// The launcher waits on an admission pipe before exec; the supervisor admits
// its PID to the scope before releasing that pipe. Membership, rather than a
// process group, tracks setsid/double-fork children.
package main

import (
	"bufio"
	"bytes"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"
)

const protocol = "linux-cgroup-v2-v1"
const mount = "/sys/fs/cgroup"

type Identity struct {
	PID   int    `json:"pid"`
	Birth string `json:"birth"`
	Alive bool   `json:"alive"`
}
type Reply struct {
	Kind            string `json:"kind,omitempty"`
	PID             int    `json:"pid,omitempty"`
	Birth           string `json:"birth,omitempty"`
	JobName         string `json:"jobName,omitempty"`
	ID              int    `json:"id,omitempty"`
	ExitCode        int    `json:"exitCode"`
	Stdout          string `json:"stdout,omitempty"`
	Stderr          string `json:"stderr,omitempty"`
	Data            string `json:"data,omitempty"`
	Failure         string `json:"failure,omitempty"`
	Message         string `json:"message,omitempty"`
	Audit           any    `json:"audit,omitempty"`
	Empty           bool   `json:"empty,omitempty"`
	OwnerAlive      bool   `json:"ownerAlive"`
	SupervisorAlive bool   `json:"supervisorAlive"`
	JobExists       bool   `json:"jobExists"`
	ActiveProcesses int    `json:"activeProcesses"`
	Verified        bool   `json:"verified"`
}
type Command struct {
	Op           string            `json:"op"`
	ID           int               `json:"id"`
	JobName      string            `json:"jobName"`
	File         string            `json:"file"`
	Args         []string          `json:"args"`
	Cwd          string            `json:"cwd"`
	Env          map[string]string `json:"env"`
	Input        string            `json:"input"`
	TimeoutMs    int64             `json:"timeoutMs"`
	MaxBytes     int64             `json:"maxBytes"`
	CancelPath   string            `json:"cancelPath"`
	StreamStderr bool              `json:"streamStderr"`
}
type Scope struct {
	name, dir  string
	owner      Identity
	supervisor Identity
	receipt    string
}
type waitResult struct {
	status syscall.WaitStatus
	err    error
}

var output = bufio.NewWriter(os.Stdout)
var outputLock sync.Mutex

func emit(value any) {
	outputLock.Lock()
	defer outputLock.Unlock()
	if err := json.NewEncoder(output).Encode(value); err == nil {
		_ = output.Flush()
	}
}
func number(value string) (int, error) {
	n, err := strconv.Atoi(value)
	if err != nil || n <= 0 {
		return 0, errors.New("invalid process id")
	}
	return n, nil
}
func validName(name string) bool {
	if len(name) != 47 || !strings.HasPrefix(name, "aether-git-") {
		return false
	}
	for _, r := range name[11:] {
		if !(r >= '0' && r <= '9' || r >= 'a' && r <= 'f' || r == '-') {
			return false
		}
	}
	return true
}
func identity(pid int) (Identity, error) {
	data, err := os.ReadFile(fmt.Sprintf("/proc/%d/stat", pid))
	if err != nil {
		if os.IsNotExist(err) {
			return Identity{PID: pid, Alive: false}, nil
		}
		return Identity{}, err
	}
	end := bytes.LastIndexByte(data, ')')
	if end < 0 {
		return Identity{}, errors.New("invalid process stat")
	}
	fields := strings.Fields(string(data[end+1:]))
	if len(fields) < 20 {
		return Identity{}, errors.New("incomplete process stat")
	}
	if fields[0] == "Z" {
		return Identity{PID: pid, Alive: false}, nil
	}
	start, err := strconv.ParseUint(fields[19], 10, 64)
	if err != nil || start == 0 {
		return Identity{}, errors.New("invalid process start time")
	}
	return Identity{PID: pid, Birth: fmt.Sprintf("%020d", start), Alive: true}, nil
}
func originalAlive(pid int, birth string) bool {
	value, err := identity(pid)
	return err == nil && value.Alive && value.Birth == birth
}
func executable() (string, error) { return filepath.EvalSymlinks("/proc/self/exe") }
func ownerCgroup() (string, error) {
	data, err := os.ReadFile("/proc/self/cgroup")
	if err != nil {
		return "", err
	}
	for _, line := range strings.Split(string(data), "\n") {
		if strings.HasPrefix(line, "0::") {
			relative := strings.TrimSpace(strings.TrimPrefix(line, "0::"))
			if relative == "/" {
				return mount, nil
			}
			relative = strings.TrimPrefix(relative, "/")
			if !filepath.IsLocal(relative) {
				return "", errors.New("invalid cgroup path")
			}
			return filepath.Join(mount, relative), nil
		}
	}
	return "", errors.New("cgroup v2 is not mounted for this process")
}
func scopeDirectory(name string) (string, error) {
	if !validName(name) {
		return "", errors.New("invalid repository scope name")
	}
	root, err := ownerCgroup()
	if err != nil {
		return "", err
	}
	// The deployment delegates the process's writable leaf cgroup. No resource
	// controller or migration of the engine is needed for process containment.
	return filepath.Join(root, name), nil
}
func write(path, value string) error { return os.WriteFile(path, []byte(value), 0600) }
func scopeExists(dir string) bool    { stat, err := os.Stat(dir); return err == nil && stat.IsDir() }
func members(dir string) ([]Identity, int, error) {
	data, err := os.ReadFile(filepath.Join(dir, "cgroup.procs"))
	if os.IsNotExist(err) {
		return nil, 0, nil
	}
	if err != nil {
		return nil, 0, err
	}
	var result []Identity
	lines := strings.Fields(string(data))
	for _, line := range lines {
		pid, err := number(line)
		if err != nil {
			return nil, 0, err
		}
		value, err := identity(pid)
		if err != nil {
			return nil, 0, err
		}
		if value.Alive {
			result = append(result, value)
		}
	}
	// Zombies still occupy cgroup.procs. Only the raw count certifies empty.
	return result, len(lines), nil
}
func drain(dir string) bool {
	deadline := time.Now().Add(10 * time.Second)
	for {
		_, count, err := members(dir)
		if err == nil && count == 0 {
			return true
		}
		if time.Now().After(deadline) {
			return false
		}
		time.Sleep(10 * time.Millisecond)
	}
}
func kill(dir string) error {
	err := write(filepath.Join(dir, "cgroup.kill"), "1")
	if os.IsNotExist(err) {
		return nil
	}
	return err
}
func remove(dir string) error {
	err := os.Remove(dir)
	if os.IsNotExist(err) {
		return nil
	}
	return err
}
func saveClosure(scope *Scope) error {
	if !drain(scope.dir) || scopeExists(scope.dir) {
		return errors.New("Linux Git closure cannot certify live members")
	}
	value := map[string]any{"protocol": protocol, "jobName": scope.name, "ownerPid": scope.owner.PID, "ownerBirth": scope.owner.Birth, "supervisorPid": scope.supervisor.PID, "supervisorBirth": scope.supervisor.Birth, "activeProcesses": 0, "closedAtUtc": time.Now().UTC().Format(time.RFC3339Nano)}
	data, err := json.Marshal(value)
	if err != nil {
		return err
	}
	data = append(data, '\n')
	temporary := scope.receipt + "." + strconv.Itoa(os.Getpid()) + ".tmp"
	file, err := os.OpenFile(temporary, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0600)
	if err != nil {
		return err
	}
	if _, err = file.Write(data); err == nil {
		err = file.Sync()
	}
	closeErr := file.Close()
	if err != nil {
		return err
	}
	if closeErr != nil {
		return closeErr
	}
	// link+unlink gives create-new receipt semantics on Unix, unlike rename.
	if err = os.Link(temporary, scope.receipt); err != nil {
		return err
	}
	return os.Remove(temporary)
}
func closeScope(scope *Scope) error {
	if err := kill(scope.dir); err != nil {
		return err
	}
	if !drain(scope.dir) {
		return errors.New("Linux Git cgroup did not become empty")
	}
	if err := remove(scope.dir); err != nil {
		return err
	}
	return saveClosure(scope)
}
func memberEvidence(dir string) [][]Identity {
	values, _, err := members(dir)
	if err != nil {
		return nil
	}
	return [][]Identity{values}
}
func scopeAudit(dir string) (int, int) {
	values, count, err := members(dir)
	if err != nil {
		return -1, -1
	}
	return len(values), count
}
func waitPID(pid int, flags int) <-chan waitResult {
	result := make(chan waitResult, 1)
	go func() {
		var status syscall.WaitStatus
		_, err := syscall.Wait4(pid, &status, flags, nil)
		result <- waitResult{status, err}
	}()
	return result
}
func awaitProcess(done <-chan waitResult) waitResult {
	select {
	case result := <-done:
		return result
	case <-time.After(10 * time.Second):
		return waitResult{err: errors.New("process wait was not confirmed")}
	}
}

func run(scope *Scope, request Command) {
	failure := ""
	exitCode := -1
	killed := false
	var stdout, stderr bytes.Buffer
	if !filepath.IsAbs(request.File) || !filepath.IsAbs(request.Cwd) || request.MaxBytes < 0 || request.TimeoutMs <= 0 {
		failure = "invalid native command"
	} else if !originalAlive(scope.owner.PID, scope.owner.Birth) {
		failure = "owner-exited"
	} else if self, err := executable(); err != nil {
		failure = err.Error()
	} else {
		launcher := exec.Command(self, append([]string{"launch", request.File}, request.Args...)...)
		launcher.Dir = request.Cwd
		launcher.Env = make([]string, 0, len(request.Env))
		for name, value := range request.Env {
			launcher.Env = append(launcher.Env, name+"="+value)
		}
		launcher.SysProcAttr = &syscall.SysProcAttr{Setsid: true}
		input, decodeErr := base64.StdEncoding.DecodeString(request.Input)
		if decodeErr != nil {
			failure = "invalid stdin"
		} else {
			stdin, e1 := launcher.StdinPipe()
			outPipe, e2 := launcher.StdoutPipe()
			errPipe, e3 := launcher.StderrPipe()
			admissionReader, admissionWriter, admissionErr := os.Pipe()
			if admissionErr == nil {
				launcher.ExtraFiles = []*os.File{admissionReader}
				defer admissionReader.Close()
				defer admissionWriter.Close()
			}
			if e1 != nil || e2 != nil || e3 != nil || admissionErr != nil {
				if stdin != nil {
					_ = stdin.Close()
				}
				if outPipe != nil {
					_ = outPipe.Close()
				}
				if errPipe != nil {
					_ = errPipe.Close()
				}
				failure = "could not create native pipes"
			} else if err := launcher.Start(); err != nil {
				failure = err.Error()
			} else {
				pid := launcher.Process.Pid
				_ = admissionReader.Close()
				admitted := write(filepath.Join(scope.dir, "cgroup.procs"), strconv.Itoa(pid)) == nil
				if !admitted {
					failure = "could not admit launcher to cgroup"
				} else if _, err := admissionWriter.Write([]byte{'G'}); err != nil {
					failure = "launcher admission was not confirmed"
				}
				_ = admissionWriter.Close()
				if failure != "" {
					killed = true
					_ = launcher.Process.Kill()
					_ = syscall.Kill(-pid, syscall.SIGKILL)
					if admitted {
						_ = kill(scope.dir)
					}
					done := make(chan error, 1)
					go func() { done <- launcher.Wait() }()
					select {
					case <-done:
					case <-time.After(10 * time.Second):
						failure = "process-scope-wait-unconfirmed"
					}
					_ = stdin.Close()
					_ = outPipe.Close()
					_ = errPipe.Close()
				} else {
					var wg sync.WaitGroup
					overflow := false
					var overflowLock sync.Mutex
					copy := func(destination io.Reader, buffer *bytes.Buffer, stream bool) {
						defer wg.Done()
						data := make([]byte, 8192)
						for {
							n, readErr := destination.Read(data)
							if n > 0 {
								overflowLock.Lock()
								overflow = overflow || int64(buffer.Len()+n) > request.MaxBytes
								overflowLock.Unlock()
								if int64(buffer.Len()+n) <= request.MaxBytes {
									_, _ = buffer.Write(data[:n])
								}
								if stream {
									emit(Reply{Kind: "stderr", ID: request.ID, Data: base64.StdEncoding.EncodeToString(data[:n])})
								}
							}
							if readErr != nil {
								return
							}
						}
					}
					wg.Add(2)
					go copy(outPipe, &stdout, false)
					go copy(errPipe, &stderr, request.StreamStderr)
					inputDone := make(chan struct{})
					go func() { _, _ = stdin.Write(input); _ = stdin.Close(); close(inputDone) }()
					done := make(chan error, 1)
					go func() { done <- launcher.Wait() }()
					deadline := time.NewTimer(time.Duration(request.TimeoutMs) * time.Millisecond)
					defer deadline.Stop()
					ticker := time.NewTicker(20 * time.Millisecond)
					defer ticker.Stop()
				wait:
					for {
						select {
						case err := <-done:
							if status, ok := launcher.ProcessState.Sys().(syscall.WaitStatus); ok {
								exitCode = status.ExitStatus()
							}
							if err != nil && exitCode < 0 {
								failure = err.Error()
							}
							break wait
						case <-deadline.C:
							failure = "timeout"
						case <-ticker.C:
							overflowLock.Lock()
							over := overflow
							overflowLock.Unlock()
							_, cancelErr := os.Stat(request.CancelPath)
							if !originalAlive(scope.owner.PID, scope.owner.Birth) {
								failure = "owner-exited"
							} else if over {
								failure = "output-limit"
							} else if cancelErr == nil {
								failure = "cancelled"
							}
						}
						if failure != "" {
							killed = true
							if err := kill(scope.dir); err != nil {
								failure = "process-scope-kill-unconfirmed"
							}
							select {
							case <-done:
							case <-time.After(10 * time.Second):
								failure = "process-scope-wait-unconfirmed"
							}
							break wait
						}
					}
					_, count, memberErr := members(scope.dir)
					if memberErr != nil {
						failure = "process-scope-audit-unconfirmed"
					}
					if failure != "" || count > 0 {
						killed = true
						if err := kill(scope.dir); err != nil {
							failure = "process-scope-kill-unconfirmed"
						}
					}
					if !drain(scope.dir) {
						failure = "process-scope-not-empty"
					}
					_ = stdin.Close()
					select {
					case <-inputDone:
					case <-time.After(10 * time.Second):
						failure = "stdin-drain-unconfirmed"
					}
					pipes := make(chan struct{})
					go func() { wg.Wait(); close(pipes) }()
					select {
					case <-pipes:
					case <-time.After(10 * time.Second):
						_ = outPipe.Close()
						_ = errPipe.Close()
						failure = "pipe-drain-unconfirmed"
					}
					overflowLock.Lock()
					over := overflow
					overflowLock.Unlock()
					if over {
						failure = "output-limit"
					}
				}
			}
		}
	}
	active, count := scopeAudit(scope.dir)
	empty := count == 0
	emit(Reply{Kind: "result", ID: request.ID, ExitCode: exitCode, Stdout: base64.StdEncoding.EncodeToString(stdout.Bytes()), Stderr: base64.StdEncoding.EncodeToString(stderr.Bytes()), Failure: failure, Audit: map[string]any{"jobName": request.JobName, "empty": empty, "activeProcesses": active, "killed": killed, "members": memberEvidence(scope.dir)}})
}
func watchScope(name string, owner, supervisor Identity, receipt string) {
	// This pipe has no protocol: EOF covers both an orderly supervisor exit and
	// SIGKILL. The watcher is deliberately outside the Git cgroup so killing the
	// scope cannot also kill its last cleanup agent.
	dir, err := scopeDirectory(name)
	if err != nil {
		return
	}
	scope := &Scope{name: name, dir: dir, owner: owner, supervisor: supervisor, receipt: receipt}
	_, _ = io.Copy(io.Discard, os.Stdin)
	if _, err := os.Stat(receipt); err == nil {
		return
	}
	// Never report a failure to a dead supervisor here. Retaining the lease is
	// the safe outcome; explicit recovery will retry and re-audit this scope.
	_ = closeScope(scope)
}

func startWatcher(scope *Scope) (*os.File, error) {
	self, err := executable()
	if err != nil {
		return nil, err
	}
	reader, writer, err := os.Pipe()
	if err != nil {
		return nil, err
	}
	command := exec.Command(self, "watch", scope.name,
		strconv.Itoa(scope.owner.PID), scope.owner.Birth,
		strconv.Itoa(scope.supervisor.PID), scope.supervisor.Birth, scope.receipt)
	command.Stdin = reader
	command.SysProcAttr = &syscall.SysProcAttr{Setsid: true}
	if err := command.Start(); err != nil {
		writer.Close()
		return nil, err
	}
	// The watcher has its only read descriptor; closing the supervisor's copy
	// ensures it observes supervisor termination without a timeout or poll.
	reader.Close()
	if err := command.Process.Release(); err != nil {
		writer.Close()
		return nil, err
	}
	return writer, nil
}

func serve(name string, owner Identity, receipt string) {
	dir, err := scopeDirectory(name)
	if err != nil || !originalAlive(owner.PID, owner.Birth) {
		emit(Reply{Kind: "fatal", Message: "Original owner or scope is invalid"})
		return
	}
	if scopeExists(dir) {
		emit(Reply{Kind: "fatal", Message: "Scope generation already exists"})
		return
	}
	if err = os.Mkdir(dir, 0700); err != nil {
		emit(Reply{Kind: "fatal", Message: fmt.Sprintf("Linux Git containment requires a writable cgroup v2 subtree: %v", err)})
		return
	}
	self, err := identity(os.Getpid())
	if err != nil {
		emit(Reply{Kind: "fatal", Message: err.Error()})
		return
	}
	scope := &Scope{name: name, dir: dir, owner: owner, supervisor: self, receipt: receipt}
	watcher, err := startWatcher(scope)
	if err != nil {
		_ = closeScope(scope)
		emit(Reply{Kind: "fatal", Message: "Linux Git cleanup watcher could not start: " + err.Error()})
		return
	}
	defer watcher.Close()
	emit(Reply{Kind: "ready", PID: self.PID, Birth: self.Birth, JobName: name})
	input := bufio.NewReader(os.Stdin)
	poisoned := false
	for originalAlive(owner.PID, owner.Birth) {
		line, err := input.ReadBytes('\n')
		if len(line) > 0 {
			var command Command
			if json.Unmarshal(line, &command) == nil {
				if command.Op == "close" {
					break
				}
				if command.JobName == name {
					if poisoned {
						emit(Reply{Kind: "result", ID: command.ID, ExitCode: -1, Failure: "process-scope-not-empty"})
					} else {
						run(scope, command)
						_, count, auditErr := members(dir)
						poisoned = auditErr != nil || count != 0
					}
				}
			}
		}
		if err != nil {
			break
		}
	}
	if err := closeScope(scope); err != nil {
		emit(Reply{Kind: "fatal", Message: err.Error()})
		return
	}
	emit(Reply{Kind: "closed", Empty: true})
}
func recoverScope(name string, owner, supervisor Identity, receipt string) {
	if originalAlive(supervisor.PID, supervisor.Birth) {
		emit(Reply{Kind: "fatal", Message: "Refusing to recover a live supervisor"})
		return
	}
	dir, err := scopeDirectory(name)
	if err != nil {
		emit(Reply{Kind: "fatal", Message: err.Error()})
		return
	}
	scope := &Scope{name: name, dir: dir, owner: owner, supervisor: supervisor, receipt: receipt}
	if !scopeExists(dir) {
		if _, err = os.Stat(receipt); err != nil {
			emit(Reply{Kind: "fatal", Message: "No live scope exists to recover"})
			return
		}
		emit(Reply{Kind: "closed", Empty: true})
		return
	}
	if err = closeScope(scope); err != nil {
		emit(Reply{Kind: "fatal", Message: err.Error()})
		return
	}
	emit(Reply{Kind: "closed", Empty: true})
}
func main() {
	if len(os.Args) < 2 {
		emit(Reply{Kind: "fatal", Message: "Missing supervisor operation"})
		return
	}
	switch os.Args[1] {
	case "launch":
		if len(os.Args) < 3 {
			os.Exit(127)
		}
		// The supervisor admits this exact PID to the scope before releasing the
		// pre-exec launcher. No Git code can execute before that handshake.
		admission := os.NewFile(uintptr(3), "admission")
		if admission == nil {
			fmt.Fprintln(os.Stderr, "missing Git containment admission")
			os.Exit(127)
		}
		var granted [1]byte
		count, readErr := admission.Read(granted[:])
		_ = admission.Close()
		if readErr != nil || count != 1 || granted[0] != 'G' {
			fmt.Fprintln(os.Stderr, "Git containment admission was not granted")
			os.Exit(127)
		}
		if err := syscall.Exec(os.Args[2], os.Args[2:], os.Environ()); err != nil {
			fmt.Fprintln(os.Stderr, err)
			os.Exit(127)
		}
	case "identity":
		if len(os.Args) != 3 {
			break
		}
		pid, err := number(os.Args[2])
		if err != nil {
			break
		}
		value, err := identity(pid)
		if err != nil {
			break
		}
		emit(value)
		return
	case "audit":
		if len(os.Args) != 7 {
			break
		}
		ownerPID, e1 := number(os.Args[3])
		supervisorPID := 0
		var e2 error
		if os.Args[5] != "0" {
			supervisorPID, e2 = number(os.Args[5])
		}
		dir, e3 := scopeDirectory(os.Args[2])
		if e1 != nil || e2 != nil || e3 != nil {
			break
		}
		ownerAlive := originalAlive(ownerPID, os.Args[4])
		supervisorAlive := supervisorPID != 0 && originalAlive(supervisorPID, os.Args[6])
		_, count, err := members(dir)
		exists := scopeExists(dir)
		emit(Reply{OwnerAlive: ownerAlive, SupervisorAlive: supervisorAlive, JobExists: exists, ActiveProcesses: count, Empty: err == nil && count == 0, Verified: err == nil && !ownerAlive && !supervisorAlive && !exists && count == 0})
		return
	case "watch":
		if len(os.Args) != 8 {
			break
		}
		ownerPID, e1 := number(os.Args[3])
		supervisorPID, e2 := number(os.Args[5])
		if e1 != nil || e2 != nil {
			break
		}
		watchScope(os.Args[2], Identity{PID: ownerPID, Birth: os.Args[4]}, Identity{PID: supervisorPID, Birth: os.Args[6]}, os.Args[7])
		return
	case "serve":
		if len(os.Args) != 6 {
			break
		}
		ownerPID, err := number(os.Args[3])
		if err != nil {
			break
		}
		serve(os.Args[2], Identity{PID: ownerPID, Birth: os.Args[4], Alive: true}, os.Args[5])
		return
	case "recover":
		if len(os.Args) != 8 {
			break
		}
		ownerPID, e1 := number(os.Args[3])
		supervisorPID, e2 := number(os.Args[5])
		if e1 != nil || e2 != nil {
			break
		}
		recoverScope(os.Args[2], Identity{PID: ownerPID, Birth: os.Args[4]}, Identity{PID: supervisorPID, Birth: os.Args[6]}, os.Args[7])
		return
	}
	emit(Reply{Kind: "fatal", Message: "Invalid supervisor operation or identity"})
}

/*
 * aether-linux-sandbox-runner.c
 *
 * Minimal zero-dependency Linux fallback OS sandbox using:
 *   1. prctl(PR_SET_NO_NEW_PRIVS, 1)
 *   2. Landlock LSM (Linux 5.13+) for explicit read-only / workspace-write FS enforcement
 *   3. seccomp-bpf filter blocking AF_INET / AF_INET6 / AF_PACKET sockets when networkMode=none
 *
 * Build on Linux x64/arm64:
 *   cc -O2 -Wall -Wextra -Werror -static -o aether-linux-sandbox-runner aether-linux-sandbox-runner.c
 *   sha256sum aether-linux-sandbox-runner > aether-linux-sandbox-runner.sha256
 */
#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <linux/audit.h>
#include <linux/filter.h>
#include <linux/landlock.h>
#include <linux/seccomp.h>
#include <stddef.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/prctl.h>
#include <sys/socket.h>
#include <sys/syscall.h>
#include <unistd.h>

#ifndef LANDLOCK_ACCESS_FS_REFER
#define LANDLOCK_ACCESS_FS_REFER (1ULL << 13)
#endif
#ifndef LANDLOCK_ACCESS_FS_TRUNCATE
#define LANDLOCK_ACCESS_FS_TRUNCATE (1ULL << 14)
#endif

static inline int ll_create_ruleset(const struct landlock_ruleset_attr *attr, size_t size, __u32 flags) {
  return (int)syscall(__NR_landlock_create_ruleset, attr, size, flags);
}
static inline int ll_add_rule(int ruleset_fd, enum landlock_rule_type type, const void *attr, __u32 flags) {
  return (int)syscall(__NR_landlock_add_rule, ruleset_fd, type, attr, flags);
}
static inline int ll_restrict_self(int ruleset_fd, __u32 flags) {
  return (int)syscall(__NR_landlock_restrict_self, ruleset_fd, flags);
}

static uint64_t supported_fs_access(int abi) {
  uint64_t access =
      LANDLOCK_ACCESS_FS_EXECUTE | LANDLOCK_ACCESS_FS_WRITE_FILE |
      LANDLOCK_ACCESS_FS_READ_FILE | LANDLOCK_ACCESS_FS_READ_DIR |
      LANDLOCK_ACCESS_FS_REMOVE_DIR | LANDLOCK_ACCESS_FS_REMOVE_FILE |
      LANDLOCK_ACCESS_FS_MAKE_CHAR | LANDLOCK_ACCESS_FS_MAKE_DIR |
      LANDLOCK_ACCESS_FS_MAKE_REG | LANDLOCK_ACCESS_FS_MAKE_SOCK |
      LANDLOCK_ACCESS_FS_MAKE_FIFO | LANDLOCK_ACCESS_FS_MAKE_BLOCK |
      LANDLOCK_ACCESS_FS_MAKE_SYM;
  if (abi >= 2) access |= LANDLOCK_ACCESS_FS_REFER;
  if (abi >= 3) access |= LANDLOCK_ACCESS_FS_TRUNCATE;
  return access;
}

static void add_path_rule(int ruleset_fd, const char *path, uint64_t allowed_access) {
  int fd = open(path, O_PATH | O_CLOEXEC);
  if (fd < 0) return;
  struct landlock_path_beneath_attr attr = {
      .allowed_access = allowed_access,
      .parent_fd = fd,
  };
  (void)ll_add_rule(ruleset_fd, LANDLOCK_RULE_PATH_BENEATH, &attr, 0);
  close(fd);
}

static int install_network_deny_seccomp(void) {
  struct sock_filter filter[] = {
      BPF_STMT(BPF_LD | BPF_W | BPF_ABS, (offsetof(struct seccomp_data, nr))),
      BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, __NR_socket, 0, 5),
      BPF_STMT(BPF_LD | BPF_W | BPF_ABS, (offsetof(struct seccomp_data, args[0]))),
      BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, AF_INET, 2, 0),
      BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, AF_INET6, 1, 0),
      BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, AF_PACKET, 0, 1),
      BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_ERRNO | (EACCES & SECCOMP_RET_DATA)),
      BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_ALLOW),
  };
  struct sock_fprog prog = {
      .len = (unsigned short)(sizeof(filter) / sizeof(filter[0])),
      .filter = filter,
  };
  return prctl(PR_SET_SECCOMP, SECCOMP_MODE_FILTER, &prog);
}

int main(int argc, char **argv) {
  int abi = ll_create_ruleset(NULL, 0, LANDLOCK_CREATE_RULESET_VERSION);
  if (argc >= 2 && strcmp(argv[1], "--self-test") == 0) {
    if (abi < 1) {
      fprintf(stderr, "Landlock unsupported (errno=%d)\n", errno);
      return 71;
    }
    if (prctl(PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0) != 0) return 72;
    int seccomp_ok = (install_network_deny_seccomp() == 0);
    int probe_sock = socket(AF_INET, SOCK_STREAM, 0);
    int blocked = (probe_sock < 0 && errno == EACCES);
    if (probe_sock >= 0) close(probe_sock);
    printf("{\"ok\":%s,\"landlockAbi\":%d,\"seccomp\":%s}\n",
           (abi >= 1 && seccomp_ok && blocked) ? "true" : "false",
           abi,
           (seccomp_ok && blocked) ? "true" : "false");
    return (abi >= 1 && seccomp_ok && blocked) ? 0 : 73;
  }

  if (abi < 1) {
    fprintf(stderr, "Landlock unsupported by kernel\n");
    return 71;
  }

  const char *network_mode = "none";
  const char *cwd = NULL;
  const char *ro_paths[128];
  const char *rw_paths[128];
  size_t ro_count = 0, rw_count = 0;
  int cmd_index = -1;

  for (int i = 1; i < argc; i++) {
    if (strcmp(argv[i], "--") == 0) {
      cmd_index = i + 1;
      break;
    } else if (strcmp(argv[i], "--network-mode") == 0 && i + 1 < argc) {
      network_mode = argv[++i];
    } else if (strcmp(argv[i], "--fs-mode") == 0 && i + 1 < argc) {
      ++i; /* enforced via explicit --ro-path / --rw-path lists */
    } else if (strcmp(argv[i], "--cwd") == 0 && i + 1 < argc) {
      cwd = argv[++i];
    } else if (strcmp(argv[i], "--ro-path") == 0 && i + 1 < argc && ro_count < 128) {
      ro_paths[ro_count++] = argv[++i];
    } else if (strcmp(argv[i], "--rw-path") == 0 && i + 1 < argc && rw_count < 128) {
      rw_paths[rw_count++] = argv[++i];
    }
  }

  if (cmd_index < 0 || cmd_index >= argc) {
    fprintf(stderr, "Missing target command after --\n");
    return 70;
  }

  uint64_t handled = supported_fs_access(abi);
  uint64_t ro_mask = handled & (LANDLOCK_ACCESS_FS_EXECUTE | LANDLOCK_ACCESS_FS_READ_FILE | LANDLOCK_ACCESS_FS_READ_DIR);
  struct landlock_ruleset_attr attr = { .handled_access_fs = handled };
  int ruleset_fd = ll_create_ruleset(&attr, sizeof(attr), 0);
  if (ruleset_fd < 0) {
    perror("landlock_create_ruleset");
    return 71;
  }

  const char *sys_ro[] = {"/usr", "/bin", "/sbin", "/lib", "/lib64", "/etc/ssl", "/etc/ld.so.cache", "/dev/null", "/dev/urandom", NULL};
  for (int i = 0; sys_ro[i]; i++) add_path_rule(ruleset_fd, sys_ro[i], ro_mask);
  for (size_t i = 0; i < ro_count; i++) add_path_rule(ruleset_fd, ro_paths[i], ro_mask);
  for (size_t i = 0; i < rw_count; i++) add_path_rule(ruleset_fd, rw_paths[i], handled);

  if (prctl(PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0) != 0) {
    perror("PR_SET_NO_NEW_PRIVS");
    close(ruleset_fd);
    return 72;
  }
  if (ll_restrict_self(ruleset_fd, 0) != 0) {
    perror("landlock_restrict_self");
    close(ruleset_fd);
    return 72;
  }
  close(ruleset_fd);

  if (strcmp(network_mode, "none") == 0) {
    if (install_network_deny_seccomp() != 0) {
      perror("seccomp");
      return 73;
    }
  }

  if (cwd && chdir(cwd) != 0) {
    perror("chdir");
    return 74;
  }

  execvp(argv[cmd_index], &argv[cmd_index]);
  perror("execvp");
  return 127;
}

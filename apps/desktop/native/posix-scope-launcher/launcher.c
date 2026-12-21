#define _POSIX_C_SOURCE 200809L
#include <errno.h>
#include <fcntl.h>
#include <poll.h>
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/types.h>
#include <sys/wait.h>
#include <unistd.h>

static void terminate_group(void) {
    pid_t group = getpgrp();
    if (group == getpid() && group > 1) kill(-group, SIGKILL);
    _exit(125);
}

static void send_line(const char *line) {
    size_t left = strlen(line);
    while (left) {
        ssize_t n = write(3, line, left);
        if (n < 0 && errno == EINTR) continue;
        if (n <= 0) terminate_group();
        line += n;
        left -= (size_t)n;
    }
}

static int group_empty(pid_t home) {
    if (setpgid(0, home) == 0) {
        int probe = kill(-getpid(), 0);
        int probe_error = probe < 0 ? errno : 0;
        if (probe_error == ESRCH) return 1;
        if (setpgid(0, 0) < 0 || getpgrp() != getpid()) _exit(125);
        if (probe_error && probe_error != EPERM) terminate_group();
    } else if (getpgrp() != getpid()) {
        _exit(125);
    }
    return 0;
}

static int run_anchor(void) {
    char line[96];
    char command[16];
    if (fcntl(3, F_GETFD) < 0) return 125;
    signal(SIGPIPE, SIG_IGN);
    if (setpgid(0, 0) < 0 || getpgrp() != getpid() || getpid() <= 1) {
        send_line("error setpgid\n");
        return 125;
    }
    snprintf(line, sizeof(line), "ready %ld\n", (long)getpid());
    send_line(line);
    for (;;) {
        ssize_t count = read(3, command, sizeof(command));
        if (count < 0 && errno == EINTR) continue;
        terminate_group();
    }
}

int main(int argc, char **argv) {
    int exec_pipe[2], status, exec_error = 0;
    size_t error_bytes = 0;
    pid_t child, outer, home;
    char line[96];
    int exec_open = 1, reaped = 0, reported = 0;
    if (argc == 2 && strcmp(argv[1], "--anchor") == 0) return run_anchor();
    if (argc < 2 || getpgrp() != getpid() || getsid(0) != getpid() || getpid() <= 1 || fcntl(3, F_GETFD) < 0) return 125;
    signal(SIGPIPE, SIG_IGN);
    signal(SIGCHLD, SIG_DFL);
    home = getpid();
    outer = fork();
    if (outer < 0) { send_line("error fork\n"); return 125; }
    if (outer > 0) {
        close(3);
        close(STDIN_FILENO);
        close(STDOUT_FILENO);
        close(STDERR_FILENO);
        while (waitpid(outer, &status, 0) < 0) {
            if (errno != EINTR) return 125;
        }
        if (WIFEXITED(status)) return WEXITSTATUS(status);
        if (WIFSIGNALED(status)) {
            int sig = WTERMSIG(status);
            signal(sig, SIG_DFL);
            raise(sig);
        }
        return 125;
    }
    if (setpgid(0, 0) < 0 || getpgrp() != getpid()) {
        send_line("error setpgid\n");
        return 125;
    }
    snprintf(line, sizeof(line), "anchor %ld\n", (long)getpid());
    send_line(line);
    if (pipe(exec_pipe) < 0) { send_line("error pipe\n"); return 125; }
    for (int i = 0; i < 2; i++) {
        if (exec_pipe[i] < 3) {
            int fd = fcntl(exec_pipe[i], F_DUPFD, 4);
            if (fd < 0) { send_line("error fcntl\n"); return 125; }
            close(exec_pipe[i]);
            exec_pipe[i] = fd;
        }
    }
    if (fcntl(exec_pipe[1], F_SETFD, FD_CLOEXEC) < 0) { send_line("error fcntl\n"); return 125; }
    child = fork();
    if (child < 0) { send_line("error fork\n"); return 125; }
    if (child == 0) {
        int err;
        close(exec_pipe[0]);
        close(3);
        signal(SIGPIPE, SIG_DFL);
        execvp(argv[1], argv + 1);
        err = errno;
        while (write(exec_pipe[1], &err, sizeof(err)) < 0 && errno == EINTR) {}
        _exit(127);
    }
    close(exec_pipe[1]);
    close(STDIN_FILENO);
    close(STDOUT_FILENO);
    close(STDERR_FILENO);
    for (;;) {
        struct pollfd fds[2] = {{3, POLLIN, 0}, {exec_pipe[0], POLLIN, 0}};
        int n;
        if (!reaped) {
            pid_t result = waitpid(child, &status, WNOHANG);
            if (result == child) reaped = 1;
            else if (result < 0 && errno != EINTR) terminate_group();
        }
        if (!exec_open && !reported) {
            if (error_bytes == 0) snprintf(line, sizeof(line), "spawn %ld\n", (long)child);
            else if (error_bytes == sizeof(exec_error)) snprintf(line, sizeof(line), "exec-error %d\n", exec_error);
            else terminate_group();
            send_line(line);
            reported = 1;
        }
        if (reaped && reported) {
            int empty = group_empty(home);
            if (child != -1) {
                const char *suffix = empty ? " empty" : "";
                if (WIFEXITED(status)) snprintf(line, sizeof(line), "exit %d%s\n", WEXITSTATUS(status), suffix);
                else if (WIFSIGNALED(status)) snprintf(line, sizeof(line), "signal %d%s\n", WTERMSIG(status), suffix);
                else terminate_group();
                send_line(line);
                child = -1;
            }
            if (empty) return 0;
        }
        fds[1].fd = exec_open ? exec_pipe[0] : -1;
        n = poll(fds, 2, 100);
        if (n < 0) { if (errno == EINTR) continue; terminate_group(); }
        if (fds[0].revents) {
            char command[16];
            ssize_t count = read(3, command, sizeof(command));
            if (count <= 0 || (count == 1 && command[0] == 'K')) terminate_group();
            terminate_group();
        }
        if (exec_open && fds[1].revents) {
            ssize_t count = read(exec_pipe[0], (char *)&exec_error + error_bytes, sizeof(exec_error) - error_bytes);
            if (count < 0) { if (errno == EINTR) continue; terminate_group(); }
            if (count == 0 || (error_bytes += (size_t)count) == sizeof(exec_error)) {
                close(exec_pipe[0]);
                exec_open = 0;
            }
        }
    }
}

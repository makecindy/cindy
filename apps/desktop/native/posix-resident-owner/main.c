#define _POSIX_C_SOURCE 200809L
#include <errno.h>
#include <poll.h>
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <sys/types.h>
#include <sys/wait.h>
#include <time.h>
#include <unistd.h>

static void stop_group(void) {
  pid_t group = getpgrp();
  if (group > 1) kill(-group, SIGKILL);
  _exit(1);
}

int main(int argc, char **argv) {
  if (argc != 2 || getpgrp() != getpid()) return 1;
  int guard[2];
  if (pipe(guard) != 0) return 1;
  pid_t watcher = fork();
  if (watcher < 0) return 1;
  if (watcher == 0) {
    close(guard[1]);
    close(0); close(1); close(2); close(3); close(4);
    char byte;
    ssize_t count;
    do { count = read(guard[0], &byte, 1); } while (count > 0 || (count < 0 && errno == EINTR));
    stop_group();
  }
  close(guard[0]);
  int ready[2], start[2];
  if (pipe(ready) != 0 || pipe(start) != 0) stop_group();
  pid_t child = fork();
  if (child < 0) stop_group();
  if (child == 0) {
    close(ready[0]); close(start[1]);
#ifdef CINDY_RESIDENT_TEST_PAUSE
    raise(SIGSTOP);
#endif
    close(guard[1]); close(3); close(4);
    char token = 'R';
    if (write(ready[1], &token, 1) != 1) _exit(1);
    close(ready[1]);
    long long deadline;
    if (read(start[0], &deadline, sizeof(deadline)) != sizeof(deadline)) _exit(1);
    close(start[0]);
#ifdef CINDY_RESIDENT_TEST_PAUSE_AFTER_AUTH
    raise(SIGSTOP);
#endif
    struct timespec now;
    if (clock_gettime(CLOCK_REALTIME, &now) != 0) _exit(1);
    if (deadline > 0 && (long long)now.tv_sec * 1000 + now.tv_nsec / 1000000 >= deadline) _exit(1);
    execl("/bin/sh", "sh", "-c", argv[1], (char *)NULL);
    _exit(127);
  }
  close(ready[1]); close(start[0]);
  int started = 0;
  int ready_to_start = 0;
  char authorization[64];
  size_t authorization_len = 0;
  for (;;) {
    int status;
    pid_t ended;
    while ((ended = waitpid(-1, &status, WNOHANG)) > 0) {
      if (ended == watcher) stop_group();
      if (ended == child) {
        char result[32];
        int n = WIFEXITED(status) ? snprintf(result, sizeof(result), "E%d\n", WEXITSTATUS(status)) :
          WIFSIGNALED(status) ? snprintf(result, sizeof(result), "S%d\n", WTERMSIG(status)) : 0;
        if (n > 0 && write(4, result, (size_t)n) != n) stop_group();
        stop_group();
      }
    }
    if (ended < 0 && errno != EINTR) stop_group();
    struct pollfd fds[2] = { { .fd = 3, .events = POLLIN }, { .fd = ready_to_start ? -1 : ready[0], .events = POLLIN } };
    int count = poll(fds, 2, 100);
    if (count < 0 && errno != EINTR) stop_group();
    if (count > 0) {
      char bytes[64];
      if (fds[0].revents) {
        if (fds[0].revents & (POLLERR | POLLHUP | POLLNVAL)) stop_group();
        ssize_t n = read(3, bytes, sizeof(bytes));
        if (n <= 0) stop_group();
        for (ssize_t i = 0; i < n; i++) {
          if (started || !ready_to_start || authorization_len >= sizeof(authorization) - 1) stop_group();
          if (bytes[i] == '\n') {
            authorization[authorization_len] = '\0';
            char *end;
            errno = 0;
            long long deadline = strtoll(authorization, &end, 10);
            if (errno || end == authorization || *end || deadline < 0) stop_group();
            if (write(start[1], &deadline, sizeof(deadline)) != sizeof(deadline)) stop_group();
            close(start[1]);
            started = 1;
          } else authorization[authorization_len++] = bytes[i];
        }
      }
      if (!started && fds[1].revents) {
        char token;
        if (read(ready[0], &token, 1) != 1 || token != 'R') stop_group();
        close(ready[0]);
        ready_to_start = 1;
        if (write(4, "R\n", 2) != 2) stop_group();
      }
    }
  }
}

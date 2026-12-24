// node-pty starts a new POSIX session. Job control gives commands their own
// process groups, so signalling the shell's process group alone misses jobs.
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <unistd.h>
#ifdef __APPLE__
#include <libproc.h>
#else
#include <dirent.h>
#endif

static void signal_job(pid_t pid, pid_t sid, int sig) {
  if (pid > 1 && pid != sid && getsid(pid) == sid) kill(pid, sig);
}

static int signal_jobs(pid_t sid, int sig) {
#ifdef __APPLE__
  int size = proc_listpids(PROC_UID_ONLY, getuid(), NULL, 0);
  if (size <= 0) return -1;
  size += 128 * sizeof(pid_t);
  pid_t *pids = malloc(size);
  if (!pids) return -1;
  int bytes = proc_listpids(PROC_UID_ONLY, getuid(), pids, size);
  for (int i = 0; i < bytes / (int)sizeof(pid_t); i++)
    signal_job(pids[i], sid, sig);
  free(pids);
  if (bytes <= 0) return -1;
#else
  DIR *dir = opendir("/proc");
  if (!dir) return -1;
  struct dirent *entry;
  while ((entry = readdir(dir)))
    signal_job(atoi(entry->d_name), sid, sig);
  closedir(dir);
#endif
  return 0;
}

int main(int argc, char **argv) {
  if (argc != 2) return 1;
  pid_t sid = atoi(argv[1]);
  if (sid <= 1 || sid == getsid(0) || getsid(sid) != sid) return 1;

  // The master is passed as stdin. Capture the foreground job before HUP
  // detaches the controlling terminal, even if process enumeration is denied.
  pid_t foreground = tcgetpgrp(STDIN_FILENO);
  close(STDIN_FILENO);
  if (signal_jobs(sid, SIGTERM) < 0) {
    fprintf(stderr, "munni: could not enumerate jobs in PTY session %d\n", sid);
    if (foreground > 1 && foreground != sid && getsid(foreground) == sid)
      kill(-foreground, SIGTERM);
  }
  if (getsid(sid) == sid) kill(sid, SIGHUP);
  for (int i = 0; i < 15; i++) usleep(100000);
  if (foreground > 1 && foreground != sid && getsid(foreground) == sid)
    kill(-foreground, SIGKILL);
  signal_jobs(sid, SIGKILL);
  if (getsid(sid) == sid) kill(sid, SIGKILL);
  return 0;
}

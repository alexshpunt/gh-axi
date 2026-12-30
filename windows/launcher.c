/*
 * Starts a script of gh-axi with Node.js, with the same arguments, streams and exit code.
 *
 * Windows starts only an `.exe` by the names `git` and `gh`. A batch file is no replacement: it changes quotes, percent
 * signs and line breaks in the arguments. scripts/windows-programs.ts builds two programs from this file:
 *
 * - `shims/git.exe` and `shims/gh.exe` run the script with their own name beside them.
 * - `windows/gh-axi-broker.exe` (with BROKER) has no window. It runs the broker and starts it again after it ended.
 */
#define UNICODE
#define _WIN32_WINNT 0x0A00
#include <windows.h>
#include <shlobj.h>
#include <wchar.h>

/* The longest command line of Windows, and the longest path. */
#define MAX_LINE 32768
#define RESTART_MS 5000

static wchar_t script[MAX_LINE], node[MAX_LINE], path[MAX_LINE], line[MAX_LINE];

static void fail(const wchar_t *text) {
  char bytes[1024];
  DWORD written;
  int length = WideCharToMultiByte(CP_UTF8, 0, text, -1, bytes, sizeof bytes, NULL, NULL);
  if (length > 1) WriteFile(GetStdHandle(STD_ERROR_HANDLE), bytes, length - 1, &written, NULL);
  ExitProcess(1);
}

/* The arguments as they came, without the name of this program. */
static const wchar_t *arguments(void) {
  const wchar_t *rest = GetCommandLineW();
  BOOL quoted = FALSE;
  for (; *rest && (quoted || (*rest != L' ' && *rest != L'\t')); rest++)
    if (*rest == L'"') quoted = !quoted;
  return rest;
}

/* The path of this program without `.exe`, or the script of the broker. */
static void find_script(void) {
  DWORD length = GetModuleFileNameW(NULL, script, MAX_LINE);
  if (length == 0 || length >= MAX_LINE) fail(L"gh-axi: the path of this program is too long.\n");
#ifdef BROKER
  wcscpy(wcsrchr(script, L'\\'), L"\\..\\dist\\broker\\main.js");
#else
  wchar_t *extension = wcsrchr(script, L'.');
  if (extension) *extension = 0;
#endif
}

/* Only PATH counts. Without it, Windows looks into the current folder first, and that can be any repository. */
static void find_node(void) {
  DWORD length = GetEnvironmentVariableW(L"PATH", path, MAX_LINE);
  if (length > 0 && length < MAX_LINE) {
    length = SearchPathW(path, L"node.exe", NULL, MAX_LINE, node, NULL);
    if (length > 0 && length < MAX_LINE) return;
  }
  fail(L"gh-axi: node.exe is not on PATH.\n");
}

static DWORD run(HANDLE job, STARTUPINFOW *start, DWORD flags) {
  PROCESS_INFORMATION child;
  DWORD code = 1;
  if (_snwprintf(line, MAX_LINE, L"\"%ls\" \"%ls\"%ls", node, script, arguments()) < 0 || line[MAX_LINE - 1])
    fail(L"gh-axi: the command line is too long.\n");
  if (!CreateProcessW(node, line, NULL, NULL, TRUE, flags | CREATE_SUSPENDED, NULL, NULL, start, &child))
    fail(L"gh-axi: Node.js did not start.\n");
  AssignProcessToJobObject(job, child.hProcess);
  ResumeThread(child.hThread);
  CloseHandle(child.hThread);
  WaitForSingleObject(child.hProcess, INFINITE);
  GetExitCodeProcess(child.hProcess, &code);
  CloseHandle(child.hProcess);
  return code;
}

/* While the limit is on, the end of this program also ends all that it started. */
static void end_together(HANDLE job, BOOL on) {
  JOBOBJECT_EXTENDED_LIMIT_INFORMATION limits = {0};
  if (on) limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
  SetInformationJobObject(job, JobObjectExtendedLimitInformation, &limits, sizeof limits);
}

#ifdef BROKER
/* The output since the start of this program, beside the state of the broker. */
static HANDLE open_log(void) {
  static wchar_t file[MAX_LINE];
  SECURITY_ATTRIBUTES inherited = {sizeof inherited, NULL, TRUE};
  DWORD length = GetEnvironmentVariableW(L"USERPROFILE", file, MAX_LINE - 100);
  if (length == 0 || length >= MAX_LINE - 100) return NULL;
  wcscat(file, L"\\.local\\state\\pi-agent-github");
  SHCreateDirectoryExW(NULL, file, NULL);
  wcscat(file, L"\\broker.log");
  HANDLE log = CreateFileW(file, FILE_APPEND_DATA, FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE, &inherited,
                           CREATE_ALWAYS, FILE_ATTRIBUTE_NORMAL, NULL);
  return log == INVALID_HANDLE_VALUE ? NULL : log;
}
#else
/* Ctrl+C reaches the script too, and the script decides. */
static BOOL WINAPI ignore_key(DWORD event) { return event == CTRL_C_EVENT || event == CTRL_BREAK_EVENT; }
#endif

int main(void) {
  STARTUPINFOW start;
  HANDLE job = CreateJobObjectW(NULL, NULL);
  find_script();
  find_node();
  end_together(job, TRUE);
#ifdef BROKER
  /* One broker for each user. */
  CreateMutexW(NULL, FALSE, L"Local\\gh-axi-broker");
  if (GetLastError() == ERROR_ALREADY_EXISTS) return 0;
  ZeroMemory(&start, sizeof start);
  start.cb = sizeof start;
  start.dwFlags = STARTF_USESTDHANDLES;
  start.hStdOutput = start.hStdError = open_log();
  for (;;) {
    run(job, &start, CREATE_NO_WINDOW);
    Sleep(RESTART_MS);
  }
#else
  /* The start information of this program also has the streams after the first three. */
  GetStartupInfoW(&start);
  start.dwFlags |= STARTF_USESTDHANDLES;
  start.hStdInput = GetStdHandle(STD_INPUT_HANDLE);
  start.hStdOutput = GetStdHandle(STD_OUTPUT_HANDLE);
  start.hStdError = GetStdHandle(STD_ERROR_HANDLE);
  SetConsoleCtrlHandler(ignore_key, TRUE);
  DWORD code = run(job, &start, 0);
  /* The token worker, which the script can start, works for other processes too. */
  end_together(job, FALSE);
  return (int)code;
#endif
}

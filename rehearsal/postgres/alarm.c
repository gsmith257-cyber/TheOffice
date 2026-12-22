// What a Postgres backend does under libfaketime: an alarm's handler reads the clock while the program allocates.
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/time.h>
#include <time.h>
static volatile sig_atomic_t fired;
static void tick(int s) { struct timeval t; gettimeofday(&t, NULL); fired++; }
int main(int argc, char **argv) {
	int seconds = atoi(argv[1]);
	struct sigaction a = { .sa_handler = tick, .sa_flags = SA_RESTART };
	sigaction(SIGALRM, &a, NULL);
	struct itimerval every = { { 0, 50 }, { 0, 50 } };
	setitimer(ITIMER_REAL, &every, NULL);
	void *held[256] = { 0 };
	unsigned seed = 1;
	clock_t end = clock() + (clock_t)seconds * CLOCKS_PER_SEC;
	long n = 0;
	do {
		for (int i = 0; i < 20000; i++, n++) {
			unsigned k = rand_r(&seed) % 256;
			free(held[k]);
			size_t size = 16 + rand_r(&seed) % 9000;
			held[k] = malloc(size);
			memset(held[k], 1, size);
		}
	} while (clock() < end);
	struct timespec t;
	clock_gettime(CLOCK_REALTIME, &t);
	printf("survived %ld allocations and %d alarms, now %ld\n", n, (int)fired, (long)t.tv_sec);
	return 0;
}

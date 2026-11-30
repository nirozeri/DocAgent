#include <stdio.h>
#include <stdlib.h>

// A point in 2D space
struct Point {
    int x;
    int y;
};

// Calculate the distance between two points
double calculate_distance(struct Point a, struct Point b) {
    int dx = b.x - a.x;
    int dy = b.y - a.y;
    return sqrt(dx * dx + dy * dy);
}

// Print a greeting message
void greet(const char* name) {
    printf("Hello, %s!\n", name);
}

static int internal_counter = 0;

static void increment_counter(void) {
    internal_counter++;
}

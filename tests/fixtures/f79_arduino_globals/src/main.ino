#include "kin.h"
#define BASE 2
#define RATIO 3

Kinematics kinematics(BASE, RATIO);       // every argument a bare name: parsed as a prototype, used as an object below
Kinematics qual(
    Kinematics::LINO_BASE,
    RATIO
);
Kinematics never_used(BASE, RATIO);       // never used as an object: stays a prototype, no global
int scale(Kinematics, RATIO);             // a real prototype with unnamed parameters

void loop() {
    kinematics.getRPM(1.0);
    qual.getRPM(2.0);
}

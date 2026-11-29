#!/bin/bash
early
early() { echo early; }
twice() { echo one; }
twice() { echo two; }
main() { twice; early; }
main

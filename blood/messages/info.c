/* Puts Info.plist into the program, where macOS looks for the permission that the
   program asks for and the sentence it shows with it. */
__attribute__((used, section("__TEXT,__info_plist"))) static const char info[] = {
#embed "Info.plist"
};

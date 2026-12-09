AnimGif NSIS plugin (play/stop)
Source: https://nsis.sourceforge.io/AnimGif_plug-in
Downloaded from: https://nsis.sourceforge.io/mediawiki/images/1/1a/AnimGif.zip

The Unicode build is placed in build/x86-unicode/animgif.dll and the ANSI build
in build/x86-ansi/animgif.dll so electron-builder can load the matching plugin
for Unicode and ANSI NSIS targets.

The plugin displays an animated GIF on a target window without blocking the
installer. The portable NSIS template uses it to overlay build/splash.gif on
the BgImage background window while the portable cache is being extracted.

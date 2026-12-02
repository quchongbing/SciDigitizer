# Publishing the static workbench

The local Python server enables PDF directly. GitHub Pages serves static files from the public repository, so it also needs an explicit PDF entry and a copy of the pinned browser runtime.

1. Use a clean development checkout. Install the pinned PDF.js with `npm ci --prefix experiments/pdf-vector --ignore-scripts`.
2. Verify the offline bundle with `npm run check`. Build the static site into a new empty directory with `npm run build:pages -- /path/to/empty/site`.
3. Synchronize tracked source into a clean checkout of the public repository with `npm run public:sync -- /path/to/public/main-checkout`. Overlay the built site on that checkout, including its `.nojekyll`, the marked HTML entries and `experiments/pdf-vector/pdf-runtime/`. Commit the result to the public repository without importing the development repository's history. Do not copy application dependencies or local project data wholesale.
4. Verify the public deployment actually contains the intended version. Use `SCIDIGITIZER_TEST_URL=https://quchongbing.github.io/SciDigitizer/ npm --prefix experiments/pdf-vector run test:browser -- --generated` with Chrome. It opens synthetic user files locally and checks PDF and image import, workspace switching, calibration and CSV downloads. Do not use a private paper as a deployment fixture.
5. Before tagging, verify CI has built the final native packages for Windows, Linux and both Mac architectures. A tag matching the version in `package.json` starts the release workflow and publishes only after packaging and verification. The existing native app packages are image-only; use the web or local workbench for PDF.

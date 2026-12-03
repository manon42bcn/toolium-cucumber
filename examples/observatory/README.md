# Observatory demo

Open this directory as its own VS Code workspace with Toolium Cucumber
installed. The feature, step definitions, and translations use fictional data.

Open `features/observatory.feature` to see the Testing gutter and the
Examples table. Invoke **Trigger Suggest** inside the text of a step to see
matching Python definitions. Hover over `[LANG:observatory.banner::en]` to
preview the English translation.

## Screenshots

- [Feature editor](../../img/feature-editor.png)
- [Step completion](../../img/step-completion.png)
- [Resource preview](../../img/resource-preview.png)
- [Scenario Results](../../img/scenario-results.png)

## Navigation demos

- [Open a Jira link in the integrated browser](../../img/jira-integrated-browser.gif)
- [Find usages of a resource key](../../img/resource-reverse-search.gif)

To try the first demo, run this from the observatory workspace:

```sh
python3 -m http.server 8765 --bind 127.0.0.1 --directory issues
```

In the feature, Cmd-click on macOS or Ctrl-click on Windows or Linux on
`ORBIT-12` to open the fictional issue beside the editor. For reverse search,
open `resources/language/messages.yaml` and invoke **Find All References**
on `banner`. The two results point to the feature and the Python step file.

## Run the feature

Create a Python virtual environment in this directory and install Behave.

```sh
python3 -m venv .venv
.venv/bin/python -m pip install behave
```

On Windows, use `.venv\Scripts\python.exe` to install Behave in the environment.
With Microsoft's Python and Python Debugger extensions installed, select this interpreter
in VS Code. Open the feature, select **Observatory: Active Feature** in
**Run and Debug**, and start the launch.

Three scenarios pass. **Reserve during a storm** fails on purpose so you can
expand the failed step in **Scenario Results**. The report goes to
`.demo-output/results.jsonl`.

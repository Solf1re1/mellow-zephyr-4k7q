import os
import subprocess

env = dict(os.environ)
env.pop('ELECTRON_RUN_AS_NODE', None)
electron = os.path.join(os.path.dirname(__file__), 'node_modules', 'electron', 'dist', 'electron.exe')
app_path = os.path.dirname(__file__)

with open(os.devnull, 'wb') as null:
    subprocess.Popen([electron, app_path], env=env, stdout=null, stderr=null, stdin=null,
                     creationflags=subprocess.DETACHED_PROCESS | subprocess.CREATE_NEW_PROCESS_GROUP)

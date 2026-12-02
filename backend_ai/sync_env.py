"""Create member configuration from the example on first launch."""

from pathlib import Path


def sync_env_file(directory: Path = Path(__file__).resolve().parent) -> Path:
    target = directory / ".env"
    try:
        with target.open("x", encoding="utf-8") as out:
            out.write((directory / ".env.example").read_text(encoding="utf-8"))
    except FileExistsError:
        pass
    return target


if __name__ == "__main__":
    print(sync_env_file())
